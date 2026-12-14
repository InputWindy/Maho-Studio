import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PROTOCOL_LOCK_PATH, PROTOCOL_LOCK_PATHS, PROTOCOL_REFERENCE_COPIES } from '../../../sdk/index.mjs';

const repositoryRoot = join(import.meta.dirname, '..', '..', '..');

export function copyFrozenTree(directory, pathMap = {}) {
  for (const path of [PROTOCOL_LOCK_PATH, ...PROTOCOL_LOCK_PATHS]) {
    const destination = join(directory, pathMap[path] ?? path);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(repositoryRoot, path), destination);
  }
}

// Recreate the original C01 layout without moving any live protocol file.
export function referenceFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'maho-c01-reference-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  copyFrozenTree(directory, PROTOCOL_REFERENCE_COPIES);
  return directory;
}
