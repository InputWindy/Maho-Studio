// Protocol lock reader for plugin and build tooling.
// The frozen lock pins six repository-relative paths. This module is the only
// place that binds those paths to the filesystem; src/core stays I/O free.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PROTOCOL_LOCK_PATH,
  PROTOCOL_LOCK_PATHS,
} from '../src/core/constants.mjs';
import { verifyProtocolLock as verifyWithReader } from '../src/core/validators.mjs';

export { PROTOCOL_LOCK_PATH, PROTOCOL_LOCK_PATHS };

// Read-only reference copies that keep a frozen path verifiable when the
// original location is outside the active write set. They never replace the
// lock entries or their digests.
export const PROTOCOL_REFERENCE_COPIES = Object.freeze({
  'docs/CORE_PROTOCOL.md': 'docs/contracts/CORE_PROTOCOL.md',
  'docs/RUN_SEMANTICS.md': 'docs/contracts/RUN_SEMANTICS.md',
  'src/runtime/host-v1.d.ts': 'docs/contracts/host-v1.d.ts',
});

export function readProtocolLock(rootDir) {
  const text = readFileSync(join(rootDir, PROTOCOL_LOCK_PATH), 'utf8');
  return JSON.parse(text);
}

export function verifyProtocolLock(rootDir, options = {}) {
  const readFile = options.readFile ?? ((absolutePath) => readFileSync(absolutePath));
  return verifyWithReader(rootDir, {
    pathMap: options.pathMap ?? {},
    readFile,
  });
}

// Prefer the original frozen path; fall back to a declared reference copy only
// when the original is absent. Returns the unmapped remainders so the caller can
// report an explicit diagnostic instead of guessing.
export function resolveProtocolLockPathMap(rootDir) {
  const pathMap = {};
  const missing = [];
  for (const path of PROTOCOL_LOCK_PATHS) {
    if (existsSync(join(rootDir, ...path.split('/')))) continue;
    const copy = PROTOCOL_REFERENCE_COPIES[path];
    if (copy && existsSync(join(rootDir, ...copy.split('/')))) pathMap[path] = copy;
    else missing.push(path);
  }
  return { pathMap, missing };
}

export function verifyProtocolLockWithReferenceCopies(rootDir, options = {}) {
  const { pathMap } = resolveProtocolLockPathMap(rootDir);
  return verifyProtocolLock(rootDir, { ...options, pathMap });
}
