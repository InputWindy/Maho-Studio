// Shared fixtures for the C16 catalog suite. Not a test file: the runner only
// discovers *.test.mjs, and every helper here is filesystem setup or plain data.
//
// The in-memory repository at the bottom implements exactly the same read-only
// port contract as the local directory adapter. Its existence here is the point:
// a third adapter needs no change in the scanner or the query layer.

import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sha256Bytes } from '../../../sdk/index.mjs';
import { buildAssetCatalog, createLocalFileRepository } from '../../../plugins/asset-library/catalog/index.mjs';

export function temporaryRoot(t, prefix = 'c16-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export function writeTree(root, files) {
  mkdirSync(root, { recursive: true });
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = join(root, ...relativePath.split('/'));
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, typeof content === 'string' ? content : Buffer.from(content));
  }
  return root;
}

export function copyTree(from, to) {
  cpSync(from, to, { recursive: true });
  return to;
}

export function localRepository(endpointId, rootDir) {
  const created = createLocalFileRepository({ endpointId, rootDir });
  assert.equal(created.statusType, 'Ok', JSON.stringify(created.diagnostics ?? []));
  return created.value;
}

export async function catalogOf(repositories) {
  const result = await buildAssetCatalog(repositories);
  assert.equal(result.statusType, 'Ok', JSON.stringify(result.diagnostics ?? []));
  return result.value;
}

export function expectOk(result, label = 'result') {
  assert.equal(result.statusType, 'Ok', `${label} was rejected: ${JSON.stringify(result.diagnostics ?? [])}`);
  return result.value;
}

export function expectRejected(result, code, label = 'result') {
  assert.equal(result.statusType, 'Rejected', `${label} was expected to be rejected with ${code}`);
  const codes = result.diagnostics.map((diagnostic) => diagnostic.code);
  assert.ok(codes.includes(code), `${label} expected ${code}, received ${codes.join(', ')}`);
  for (const diagnostic of result.diagnostics) {
    assert.ok(['Info', 'Warning', 'Error'].includes(diagnostic.severityType));
    assert.equal(typeof diagnostic.message, 'string');
  }
  return result.diagnostics;
}

export function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export const CRATE_DESCRIPTOR = Object.freeze({
  descriptorVersion: 1,
  assetName: 'crate',
  primaryPath: 'crate.glb',
  formatType: 'glb',
  tags: ['prop', 'wood'],
  bounds: { min: [0, 0, 0], max: [1, 2, 3] },
  triangleCount: 1200,
  dependencies: [{ relativePath: 'textures/crate_albedo.png', roleType: 'Albedo' }],
  license: { recordPath: 'license.json' },
});

// One complete, licensed, dependency-complete asset. `metadata` overrides fields
// and an explicit undefined removes one (JSON.stringify drops undefined values),
// which keeps the negative fixtures honest about what the descriptor omits.
export function assetTree(options = {}) {
  const {
    primary = 'crate-primary-bytes',
    albedo = 'crate-albedo-bytes',
    metadata = {},
    license = { licenseId: 'studio-demo', grantedUses: ['InternalReview'] },
    withLicense = true,
    extra = {},
  } = options;
  const descriptor = { ...CRATE_DESCRIPTOR, ...metadata };
  const files = {
    'props/crate/crate.glb': primary,
    'props/crate/textures/crate_albedo.png': albedo,
    'props/crate/crate.asset.json': json(descriptor),
    ...extra,
  };
  if (withLicense) files['props/crate/license.json'] = json(license);
  return files;
}

// A predicate over the whole serialized catalog, used to prove that no machine
// absolute path, no drive letter and no temporary root leaked into the result.
export function assertNoMachinePath(catalog, forbidden) {
  const text = JSON.stringify(catalog);
  for (const fragment of forbidden) {
    assert.equal(typeof fragment, 'string');
    assert.equal(
      text.includes(fragment),
      false,
      `the catalog leaked a machine path fragment: ${fragment}`,
    );
  }
  assert.equal(/[A-Za-z]:[\\/]/.test(text), false, 'the catalog contains a drive letter path');
  assert.equal(text.includes('\\\\'), false, 'the catalog contains a network share path');
}

// Read-only port over an in-memory file map. Same contract as the local adapter:
// logical forward-slash paths, content digests, contract failure codes.
export function createMemoryRepository(options) {
  const { endpointId, files, available = true, unreadable = [], suffix = '' } = options;
  const store = new Map();
  for (const [relativePath, content] of Object.entries(files)) {
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    store.set(relativePath, new Uint8Array(bytes));
  }
  const name = `${endpointId}${suffix}`;
  const notFound = (relativePath) => ({
    statusType: 'Rejected',
    diagnostics: [
      { code: 'PathNotFound', severityType: 'Error', message: `"${relativePath}" does not exist under endpoint "${name}"` },
    ],
  });

  return {
    endpointId: name,
    portVersion: 1,

    async probe() {
      if (available) return { statusType: 'Ok', value: { endpointId: name } };
      return {
        statusType: 'Rejected',
        diagnostics: [
          {
            code: 'CatalogRootUnavailable',
            severityType: 'Error',
            message: `endpoint "${name}" root is missing or unreadable`,
          },
        ],
      };
    },

    async listDirectory(relativePath = '') {
      if (relativePath !== '' && store.has(relativePath)) {
        return {
          statusType: 'Rejected',
          diagnostics: [
            { code: 'NotADirectory', severityType: 'Error', message: `"${relativePath}" is not a directory` },
          ],
        };
      }
      const prefix = relativePath === '' ? '' : `${relativePath}/`;
      const directories = new Set();
      const children = new Set();
      for (const key of store.keys()) {
        if (!key.startsWith(prefix)) continue;
        const segments = key.slice(prefix.length).split('/');
        if (segments.length === 1) children.add(segments[0]);
        else directories.add(segments[0]);
      }
      if (relativePath !== '' && directories.size === 0 && children.size === 0) return notFound(relativePath);
      const entries = [
        ...[...directories].map((segment) => ({ relativePath: `${prefix}${segment}`, entryType: 'Directory' })),
        ...[...children].map((segment) => ({ relativePath: `${prefix}${segment}`, entryType: 'File' })),
      ];
      entries.sort((left, right) => (left.relativePath < right.relativePath ? -1 : 1));
      return { statusType: 'Ok', value: { entries, diagnostics: [] } };
    },

    async readFile(relativePath) {
      if (!store.has(relativePath)) return notFound(relativePath);
      if (unreadable.includes(relativePath)) {
        return {
          statusType: 'Rejected',
          diagnostics: [
            { code: 'PathUnreadable', severityType: 'Error', message: `"${relativePath}" is unreadable` },
          ],
        };
      }
      const bytes = store.get(relativePath);
      return { statusType: 'Ok', value: { bytes, contentDigest: sha256Bytes(bytes), byteLength: bytes.byteLength } };
    },
  };
}
