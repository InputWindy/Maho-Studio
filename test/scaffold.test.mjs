import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { root, sources } from '../scripts/sources.mjs';

const files = new Map(Array.from(sources(), ({ file, text }) => [file, text]));

test('the scaffold includes the documented modules, plugin areas and SDK', () => {
  const modules = ['core', 'runtime', 'registry', 'coordination', 'evidence'];
  const plugins = [
    'blender', 'houdini', 'substance', 'character', 'animation', 'maho',
    'asset-library', 'asset-compiler', 'visual-review', 'agent-planner', 'learning',
  ];
  const required = [
    'README.md', 'AGENTS.md', 'LICENSE', 'package.json', '.gitattributes',
    join('docs', 'PROGRAMMABLE_GAME_PIPELINE_ARCHITECTURE.md'),
    join('sdk', 'README.md'),
    ...modules.map(name => join('src', name, 'README.md')),
    ...plugins.map(name => join('plugins', name, 'README.md')),
  ];
  for (const file of required) assert.ok(files.get(file)?.trim(), file);
});

test('the host uses Node built-ins only', () => {
  const manifest = JSON.parse(files.get('package.json'));
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    assert.deepEqual(Object.keys(manifest[key] ?? {}), [], key);
  }
  assert.equal(existsSync(join(root, 'node_modules')), false);
});

test('UTF-8 sources with LF and no BOM use portable paths and respect the classification suffix', () => {
  const forbidden = /k[i]nd\b/i;
  const localPath = /\b[A-Za-z]:[\\/]|\/(?:Users|home)\/[\w.-]+\/|\\\\[\w.$-]+\\[\w.$-]+/;
  for (const [file, text] of files) {
    if (file !== 'LICENSE') assert.doesNotMatch(text, forbidden, file);
    assert.doesNotMatch(text, localPath, file);
  }
});
