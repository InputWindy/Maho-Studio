import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkRepo } from '../../../scripts/check.mjs';
import { listSourceFiles, root } from '../../../scripts/sources.mjs';
import { discoverTestFiles } from '../../../scripts/test.mjs';

function fixture(t) {
  const target = mkdtempSync(join(tmpdir(), 'delivery-'));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  const put = (file, content = '') => {
    const absolute = join(target, file);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  };
  return { target, put };
}

test('A08 inventory prunes every private output and retains near matches', (t) => {
  const { target, put } = fixture(t);
  const rules = readFileSync(join(root, '.gitignore'), 'utf8').split('\n')
    .map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  assert.ok(rules.includes('/.local/'));
  for (const rule of rules) {
    const path = (rule.startsWith('/') ? rule.slice(1) : 'test/sub/' + rule).replace('*', 'example');
    put(path.endsWith('/') ? path + 'private.test.mjs' : path, 'bad\r\n');
  }
  put('.local/node_modules/pkg/module.mjs');
  put('engine/private.mjs');
  put('test/sub/node_modules/pkg/module.mjs');
  const delivered = [
    'test/sub/.local/real.test.mjs', 'test/coverage', 'plugins/visual-review/coverage/index.mjs', 'plugins/a/models/entry.mjs',
    'src/engine/adapter.mjs', 'datasets/baselines/group/index.json',
    'datasets/baselines/group/examples/raw/example.txt', 'datasets/curated/group/index.json',
    'datasets/splits/group/records.md', 'datasets/other/group/records/index.md',
    'test/real.test.mjs', 'test/real.log.md', 'docs/checkpoints/notes.md',
  ];
  for (const name of delivered) put(name);
  const dependencies = [];
  const files = listSourceFiles(target, (file) => dependencies.push(file));
  assert.deepEqual(files.map(({ file }) => file), delivered.sort());
  assert.deepEqual(dependencies, ['test/sub/node_modules']);
  assert.deepEqual(discoverTestFiles(target), [
    join(target, 'test/real.test.mjs'), join(target, 'test/sub/.local/real.test.mjs'),
  ]);
});

test('A08 delivery gate rejects forbidden dependencies and accepts public SDK access', (t) => {
  const { target, put } = fixture(t);
  const cases = [
    ['src/runtime/leak.mjs', "export * from '../../host/storage/index.mjs';", 'layer.src-outside'],
    ['src/registry/io.mjs', "import 'node:fs';", 'layer.core-builtin'],
    ['src/core/vocabulary.mjs', '// Blender', 'layer.domain-name'],
    ['sdk/leak.d.ts', "import type { X } from '../host/storage/index.mjs';", 'layer.sdk-forbidden'],
    ['plugins/a/core.mjs', "import '../../src/core/index.mjs';", 'layer.plugin-forbidden'],
    ['plugins/a/host.mjs', "import('../../host/workers/index.mjs');", 'layer.plugin-forbidden'],
    ['plugins/a/private.mjs', "import '../../sdk/random/identity.mjs';", 'layer.plugin-forbidden'],
    ['plugins/a/dynamic.mjs', "import('../' + name);", 'imports.dynamic'],
    ['plugins/a/encoded.mjs', "import '../%62/index.mjs';", 'imports.noncanonical'],
    ['host/test.mjs', "import '../engine/module.mjs';", 'layer.engine'],
    ['host/hidden.mjs', "import '../.local/private.mjs';", 'imports.undelivered'],
    ['host/builtin.mjs', "import 'node:nonexistent';", 'imports.unknown-builtin'],
    ['docs/.local/notes.md', 'bad\r\n', 'source.crlf'],
  ];
  for (const [file, content] of cases) put(file, content);
  put('plugins/a/public.mjs', "import '../../sdk/index.mjs'; import '../../sdk/random/index.mjs';");
  put('.local/private.mjs');
  put('docs/contracts/host-v1.d.ts', "import type { Id } from '../core/protocol-v1.d.ts';");
  put('src/core/protocol-v1.d.ts', 'export type Id = string;');
  put('sdk/index.mjs');
  put('sdk/random/index.mjs');
  const { diagnostics } = checkRepo(target);
  for (const [file, , code] of cases) {
    assert.ok(diagnostics.some((item) => item.file === file && item.code === code), file + ' requires ' + code);
  }
  assert.deepEqual(diagnostics.filter((item) => item.file === 'plugins/a/public.mjs'), []);
  assert.deepEqual(diagnostics.filter((item) => item.file?.endsWith('host-v1.d.ts')), []);
});
