import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import * as pluginApi from '../../../plugins/asset-library/catalog/index.mjs';
import { checkRepo } from '../../../scripts/check.mjs';

const repositoryRoot = join(import.meta.dirname, '..', '..', '..');
const pluginPath = ['plugins', 'asset-library', 'catalog'];
const pluginRoot = join(repositoryRoot, ...pluginPath);

// Layers a plugin may never import. `scripts/check.mjs` enforces this statically;
// the assertions here make the property part of the regression suite itself.
const FORBIDDEN_TARGETS = [
  'src/runtime/',
  'src/registry/',
  'src/coordination/',
  'src/evidence/',
  'environment/',
  'tools/',
  'engine/',
];

function pluginModuleNames() {
  return readdirSync(pluginRoot)
    .filter((name) => name.endsWith('.mjs'))
    .sort();
}

function sourceOf(name) {
  return readFileSync(join(pluginRoot, name), 'utf8');
}

test('the repository gate is green and reports nothing for the plugin tree', () => {
  const result = checkRepo(repositoryRoot);

  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  const pluginDiagnostics = result.diagnostics.filter(
    (diagnostic) => typeof diagnostic.file === 'string' && diagnostic.file.startsWith('plugins/'),
  );
  assert.deepEqual(pluginDiagnostics, [], 'the plugin must contribute no delivery diagnostic');
  for (const code of [
    'layer.plugin-forbidden',
    'layer.cross-plugin',
    'imports.third-party',
    'imports.absolute',
    'imports.escape',
    'text.machine-path',
    'text.banned-suffix',
    'source.crlf',
    'source.bom',
  ]) {
    assert.equal(
      result.diagnostics.some((diagnostic) => diagnostic.code === code),
      false,
      `${code} must not be reported anywhere in the repository`,
    );
  }
});

test('the plugin imports only Node built-ins, the public SDK and its own modules', () => {
  const names = pluginModuleNames();
  assert.ok(names.includes('index.mjs'));
  assert.ok(names.includes('repository_port.mjs'));
  assert.ok(names.includes('scanner.mjs'));
  assert.ok(names.includes('query.mjs'));

  for (const name of names) {
    const source = sourceOf(name);
    const specifiers = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]);
    assert.ok(specifiers.length > 0, `${name} must declare its imports explicitly`);

    for (const specifier of specifiers) {
      if (specifier.startsWith('node:')) continue;
      assert.ok(specifier.startsWith('.'), `${name} imports the bare package "${specifier}"`);
      assert.ok(
        specifier.startsWith('./') || specifier.endsWith('sdk/index.mjs'),
        `${name} imports "${specifier}"; only own modules and the public SDK are allowed`,
      );
      for (const target of FORBIDDEN_TARGETS) {
        assert.equal(specifier.includes(target), false, `${name} reaches into ${target}`);
      }
    }
    assert.equal(/\brequire\s*\(/.test(source), false, `${name} uses require()`);
    assert.equal(/\bimport\s*\(/.test(source), false, `${name} uses a dynamic import`);
  }
});

test('the plugin surface is the catalog API and nothing from the host', () => {
  for (const name of ['createLocalFileRepository', 'buildAssetCatalog', 'queryAssetCatalog', 'verifyAssetEntry']) {
    assert.equal(typeof pluginApi[name], 'function', `the plugin must export ${name}()`);
  }
  const exported = Object.keys(pluginApi);
  for (const forbidden of ['createEvidenceService', 'createLedger', 'createRuntime', 'createRegistry']) {
    assert.equal(exported.includes(forbidden), false, `the plugin must not re-export ${forbidden}`);
  }
});

test('every plugin module is reachable without a side effect on import', async () => {
  for (const name of pluginModuleNames()) {
    const loaded = await import(`../../../plugins/asset-library/catalog/${name}`);
    assert.equal(typeof loaded, 'object');
  }
});
