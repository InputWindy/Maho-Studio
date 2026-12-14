import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { checkRepo } from '../../../scripts/check.mjs';
import { discoverTestFiles } from '../../../scripts/test.mjs';
import { PROTOCOL_REFERENCE_COPIES } from '../../../sdk/index.mjs';
import { copyFrozenTree, referenceFixture } from './frozen-fixture.mjs';

const repositoryRoot = join(import.meta.dirname, '..', '..', '..');
const hex = (letter) => `sha256:${letter.repeat(64)}`;
const backslash = String.fromCharCode(92);
const machinePath = ['C:', 'Users', 'someone', 'file.txt'].join(backslash);
const posixMachinePath = ['', 'home', 'someone', 'file.txt'].join('/');
const bannedWord = ['k', 'i', 'n', 'd'].join('');

function writeAt(root, relativePath, content) {
  const absolute = join(root, ...relativePath.split('/'));
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
  return absolute;
}

function writePackage(root, overrides = {}) {
  writeAt(
    root,
    'package.json',
    `${JSON.stringify(
      {
        name: 'c01-fixture',
        version: '1.0.0',
        private: true,
        type: 'module',
        engines: { node: '>=24.0.0' },
        exports: {
          '.': './sdk/index.mjs',
          './sdk': './sdk/index.mjs',
          './sdk/v1': './sdk/v1.mjs',
          './core': './src/core/index.mjs',
        },
        scripts: {
          check: 'node scripts/check.mjs',
          test: 'node scripts/test.mjs',
        },
        ...overrides,
      },
      null,
      2,
    )}\n`,
  );
}

function cleanRepository(root) {
  writePackage(root);
  writeAt(root, 'sdk/index.mjs', '');
  writeAt(root, 'sdk/v1.mjs', '');
  writeAt(root, 'src/core/index.mjs', '');
  copyFrozenTree(root);
}

async function withFixture(run) {
  const directory = mkdtempSync(join(tmpdir(), 'maho-c01-repo-'));
  try {
    return await run(directory);
  } finally {
    if (!directory.startsWith(tmpdir())) throw new Error('refusing to remove a directory outside the temporary root');
    rmSync(directory, { recursive: true, force: true });
  }
}

function codesOf(result) {
  return result.diagnostics.map((diagnostic) => diagnostic.code);
}

// node:test refuses a nested run() from inside a test file. The production
// entry point is a standalone process, so exercise that exact boundary here.
function runSuiteInChild(targetRoot) {
  const moduleUrl = pathToFileURL(join(repositoryRoot, 'scripts', 'test.mjs')).href;
  const helper = join(targetRoot, '.run-suite.mjs');
  writeFileSync(
    helper,
    `import { runTestSuite } from ${JSON.stringify(moduleUrl)};\n` +
      'const result = await runTestSuite(process.argv[2]);\n' +
      'process.stdout.write(JSON.stringify(result));\n',
  );
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const stdout = execFileSync(process.execPath, [helper, targetRoot], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(stdout);
}

test('checkRepo accepts a clean fixture that carries the restored lock', async () => {
  await withFixture((directory) => {
    cleanRepository(directory);
    const result = checkRepo(directory);
    assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
    assert.equal(result.files > 0, true);
    assert.equal(result.relocated.length, 0);
  });
});

test('the delivery gate requires original paths and rejects a second protocol tree', (t) => {
  const directory = referenceFixture(t);
  const missing = checkRepo(directory);
  assert.equal(missing.ok, false);
  assert.equal(codesOf(missing).filter((code) => code === 'protocol-lock.missing').length, 3);
  assert.equal(missing.relocated.length, 3);

  copyFrozenTree(directory);
  const duplicate = checkRepo(directory);
  assert.equal(duplicate.ok, false);
  assert.deepEqual(duplicate.diagnostics.filter((item) => item.code === 'protocol-lock.duplicate')
    .map((item) => item.file).sort(), Object.values(PROTOCOL_REFERENCE_COPIES).sort());
});

test('checkRepo rejects a byte-order mark and CRLF into the source inventory', async () => {
  await withFixture((directory) => {
    mkdirSync(join(directory, 'docs'), { recursive: true });
    writeFileSync(
      join(directory, 'docs', 'bom.md'),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('plain\n', 'utf8')]),
    );
    writeAt(directory, 'docs/crlf.md', 'first\r\nsecond\r\n');
    const result = checkRepo(directory);
    const codes = codesOf(result);
    assert.ok(codes.includes('source.bom'));
    assert.ok(codes.includes('source.crlf'));
  });
});

test('checkRepo rejects the competing suffix and machine absolute paths', async () => {
  await withFixture((directory) => {
    writeAt(directory, 'docs/banned.md', `a ${bannedWord} appears here\n`);
    writeAt(directory, 'docs/path.md', `open ${machinePath} for details\n`);
    writeAt(directory, 'docs/posix-path.md', `open ${posixMachinePath} for details\n`);
    const result = checkRepo(directory);
    const codes = codesOf(result);
    assert.ok(codes.includes('text.banned-suffix'));
    assert.ok(codes.includes('text.machine-path'));
  });
});

test('checkRepo rejects invalid JavaScript and executable declarations', async () => {
  await withFixture((directory) => {
    writeAt(directory, 'src/core/broken.mjs', 'export const value = ;\n');
    writeAt(directory, 'src/core/executable.d.ts', 'export type A = string;\nconsole.log(1);\n');
    writeAt(directory, 'src/core/unparseable.d.ts', 'export type A = ;\n');
    const result = checkRepo(directory);
    const codes = codesOf(result);
    assert.ok(codes.includes('syntax.invalid'));
    assert.ok(codes.includes('declaration.executable'));
    assert.ok(codes.includes('declaration.syntax'));
  });
});

test('checkRepo rejects invalid UTF-8, third-party imports and escaped specifiers', async () => {
  await withFixture((directory) => {
    mkdirSync(join(directory, 'docs'), { recursive: true });
    writeFileSync(join(directory, 'docs', 'invalid.md'), Buffer.from([0x80, 0x0a]));
    writeAt(directory, 'src/core/third-party.mjs', "import example from 'leftpad';\n");
    writeAt(directory, 'src/core/regex-literal.mjs', "export const pattern = /import 'leftpad'/;\n");
    writeAt(directory, 'src/core/absolute.mjs', "import '/outside/example.mjs';\n");
    writeAt(directory, 'src/core/escape.mjs', "import '../../../../outside.mjs';\n");
    const result = checkRepo(directory);
    const codes = codesOf(result);
    assert.ok(codes.includes('source.utf8'));
    assert.ok(codes.includes('imports.third-party'));
    assert.ok(codes.includes('imports.absolute'));
    assert.ok(codes.includes('imports.escape'));
    assert.ok(
      !result.diagnostics.some(
        (entry) => entry.code === 'imports.third-party' && entry.file === 'src/core/regex-literal.mjs',
      ),
      'a regular expression literal must not be read as an import',
    );
  });
});

test('checkRepo rejects every forbidden cross-layer import direction', async () => {
  await withFixture((directory) => {
    writeAt(directory, 'src/core/runtime-leak.mjs', "import '../../src/runtime/host-v1.mjs';\n");
    writeAt(directory, 'src/core/runtime-leak.d.ts', "import type { X } from '../runtime/host-v1.d.ts';\nexport type Y = X;\n");
    writeAt(directory, 'src/core/io-leak.mjs', "import { readFileSync } from 'node:fs';\n");
    writeAt(directory, 'src/core/sdk-leak.mjs', "import '../../sdk/index.mjs';\n");
    writeAt(directory, 'sdk/runtime-leak.mjs', "import '../src/runtime/host-v1.mjs';\n");
    writeAt(directory, 'sdk/multiline-leak.mjs', "export {\n  example,\n} from '../src/runtime/host-v1.mjs';\n");
    writeAt(directory, 'sdk/process-leak.mjs', "import { execFileSync } from 'node:child_process';\n");
    writeAt(directory, 'plugins/one/runtime-leak.mjs', "import '../../src/runtime/host-v1.mjs';\n");
    writeAt(directory, 'plugins/one/cross.mjs', "import '../two/index.mjs';\n");
    writeAt(directory, 'plugins/two/index.mjs', 'export const two = 1;\n');
    const result = checkRepo(directory);
    const codes = codesOf(result);
    for (const code of [
      'layer.core-forbidden',
      'layer.core-builtin',
      'layer.core-outside',
      'layer.sdk-forbidden',
      'layer.sdk-builtin',
      'layer.plugin-forbidden',
      'layer.cross-plugin',
    ]) {
      assert.ok(codes.includes(code), `${code} was not reported: ${codes.join(', ')}`);
    }
  });
});

test('checkRepo rejects package metadata drift', async () => {
  await withFixture((directory) => {
    writePackage(directory, {
      type: 'commonjs',
      engines: { node: '>=22.0.0' },
      scripts: { check: 'node wrong.mjs', test: 'node wrong-test.mjs' },
      exports: {
        '.': './missing.mjs',
        './sdk': './sdk/index.mjs',
        './sdk/v1': './sdk/v1.mjs',
        './core': './src/core/index.mjs',
      },
    });
    const result = checkRepo(directory);
    const codes = codesOf(result);
    for (const code of ['package.type', 'package.engines', 'package.script', 'package.exports-target']) {
      assert.ok(codes.includes(code), `${code} was not reported: ${codes.join(', ')}`);
    }
  });
});

test('checkRepo rejects dependencies, node_modules and a broken exports map', async () => {
  await withFixture((directory) => {
    writePackage(directory, {
      dependencies: { example: '1.0.0' },
      exports: { '.': './sdk/index.mjs', './sdk': './sdk/index.mjs', './sdk/v1': './sdk/v1.mjs' },
    });
    writeAt(directory, 'node_modules/example/index.mjs', 'export default 1;\n');
    const result = checkRepo(directory);
    const codes = codesOf(result);
    assert.ok(codes.includes('package.dependency'));
    assert.ok(codes.includes('package.node-modules'));
    assert.ok(codes.includes('package.exports'));
  });
});

test('checkRepo reports a broken protocol lock structure and a missing lock', async () => {
  await withFixture((directory) => {
    writeAt(directory, 'sdk/protocol-lock.json', `${JSON.stringify({ protocol: 'studio.operator/1.0', files: { 'sdk/PROTOCOL.md': hex('a') } })}\n`);
    const broken = checkRepo(directory);
    assert.ok(codesOf(broken).includes('protocol-lock.structure'));

    rmSync(join(directory, 'sdk', 'protocol-lock.json'));
    const missing = checkRepo(directory);
    assert.ok(codesOf(missing).includes('protocol-lock.missing'));
  });
});

test('checkRepo reports a digest mismatch against the restored lock', async () => {
  await withFixture((directory) => {
    cleanRepository(directory);
    const lock = JSON.parse(readFileSync(join(directory, 'sdk', 'protocol-lock.json'), 'utf8'));
    lock.files['sdk/v1.d.ts'] = hex('0');
    writeFileSync(join(directory, 'sdk', 'protocol-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
    const result = checkRepo(directory);
    assert.equal(result.ok, false);
    const diagnostics = result.diagnostics.filter((entry) => entry.code === 'protocol-lock.digest');
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0].message, /sdk\/v1\.d\.ts/);
  });
});

test('checkRepo reports a missing target root and an empty target root', async () => {
  const missingRoot = join(tmpdir(), `maho-c01-missing-${process.pid}-${Date.now()}`);
  const missing = checkRepo(missingRoot);
  assert.equal(missing.ok, false);
  assert.ok(codesOf(missing).includes('source.root'));

  await withFixture((directory) => {
    const empty = checkRepo(directory);
    assert.equal(empty.ok, false);
    assert.ok(codesOf(empty).includes('source.no-files'));
  });
});

test('checkRepo rejects malformed package JSON', async () => {
  await withFixture((directory) => {
    writeAt(directory, 'package.json', '{ not json\n');
    const result = checkRepo(directory);
    assert.ok(codesOf(result).includes('package.json'));
  });
});

test('runTestSuite rejects an empty suite and an empty test file', async () => {
  await withFixture((directory) => {
    const emptySuite = runSuiteInChild(directory);
    assert.equal(emptySuite.ok, false);
    assert.ok(emptySuite.diagnostics.some((entry) => entry.code === 'test.no-files'));

    writeAt(directory, 'test/empty.test.mjs', "import test from 'node:test';\n");
    const emptyFile = runSuiteInChild(directory);
    assert.equal(emptyFile.ok, false);
    assert.ok(emptyFile.diagnostics.some((entry) => entry.code === 'test.empty-file'));
  });
});

test('runTestSuite rejects skipped and TODO cases', async () => {
  await withFixture((directory) => {
    writeAt(
      directory,
      'test/skip.test.mjs',
      "import test from 'node:test';\ntest('passing', () => {});\ntest('later', { skip: true }, () => {});\n",
    );
    writeAt(
      directory,
      'test/todo.test.mjs',
      "import test from 'node:test';\ntest('passing', () => {});\ntest('later', { todo: true }, () => {});\n",
    );
    const result = runSuiteInChild(directory);
    assert.equal(result.ok, false);
    assert.equal(result.skipped, 1);
    assert.equal(result.todo, 1);
    assert.ok(result.diagnostics.some((entry) => entry.code === 'test.skipped'));
    assert.ok(result.diagnostics.some((entry) => entry.code === 'test.todo'));
  });
});

test('runTestSuite rejects failed cases and accepts a green suite', async () => {
  await withFixture((directory) => {
    writeAt(
      directory,
      'test/fail.test.mjs',
      "import test from 'node:test';\ntest('bad', () => { throw new Error('boom'); });\n",
    );
    const failed = runSuiteInChild(directory);
    assert.equal(failed.ok, false);
    assert.equal(failed.failed, 1);
    assert.ok(failed.diagnostics.some((entry) => entry.code === 'test.failed'));

    rmSync(join(directory, 'test', 'fail.test.mjs'));
    writeAt(
      directory,
      'test/good.test.mjs',
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\n" +
        "test('one', () => assert.equal(1, 1));\ntest('two', () => assert.ok(true));\n",
    );
    const green = runSuiteInChild(directory);
    assert.equal(green.ok, true, JSON.stringify(green.diagnostics));
    assert.equal(green.files.length, 1);
    assert.equal(green.cases, 2);
    assert.equal(green.passed, 2);
    assert.equal(green.failed, 0);
    assert.equal(green.skipped, 0);
    assert.equal(green.todo, 0);
  });
});

test('the runner discovers work-order tests recursively and reports counts', () => {
  const files = discoverTestFiles(repositoryRoot).map((file) => relative(repositoryRoot, file).split('\\').join('/'));
  for (const expected of [
    'test/work-orders/C01/core-validators.test.mjs',
    'test/work-orders/C01/protocol-lock-and-vectors.test.mjs',
    'test/work-orders/C01/repo-checks-and-runner.test.mjs',
  ]) {
    assert.ok(files.includes(expected), `${expected} was not discovered`);
  }
  assert.ok(files.every((file) => file.endsWith('.test.mjs')));
  assert.deepEqual(files, [...files].sort());
});
