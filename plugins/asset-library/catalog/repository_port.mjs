// C16 — asset-library catalog: read-only repository port.
//
// The catalog is endpoint-agnostic by construction: every source of bytes is a
// port the host configures. A port answers with logical paths (forward slashes,
// endpoint relative) and content digests. It never returns a machine absolute
// path, and nothing derived from one is allowed into a catalog record.
//
// Port contract (version 1)
//
//   endpointId                 string matching the protocol Id grammar
//   probe()                    Result<{ endpointId }>
//                              Rejected with CatalogRootUnavailable when the
//                              endpoint root is missing or unreadable
//   listDirectory(path)        Result<{ entries, diagnostics }>
//                              entries: [{ relativePath, entryType }]
//                              entryType: File | Directory
//   readFile(path)             Result<{ bytes, contentDigest, byteLength }>
//
// A port failure is a Result with one or more diagnostics. The codes below are
// part of the contract because the scanner maps them onto dependency and license
// diagnostics; a new adapter must reuse them instead of inventing synonyms.
//
//   PathNotFound        the logical path does not exist
//   NotAFile            the logical path exists but is not a regular file
//   NotADirectory       the logical path exists but is not a directory
//   PathUnreadable      the logical path exists but the bytes cannot be read
//   UnsafeRelativePath  the requested path is absolute, uses backslashes or
//                       contains relative segments
//   SymlinkEscape       the path resolves outside the endpoint root
//
// Only Node built-ins and the public SDK are imported here: a plugin may not
// reach into the host layers, which `scripts/check.mjs` enforces statically.

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { sha256Bytes } from '../../../sdk/index.mjs';

export const REPOSITORY_PORT_VERSION = 1;
export const ENTRY_TYPE_VALUES = Object.freeze(['File', 'Directory']);
export const ENDPOINT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const PORT_FAILURE_CODES = Object.freeze([
  'PathNotFound',
  'NotAFile',
  'NotADirectory',
  'PathUnreadable',
  'UnsafeRelativePath',
  'SymlinkEscape',
]);

// Local domain error. Every catalog function converts it into a protocol Result
// instead of letting it escape, so callers never have to catch a domain failure.
export class CatalogError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CatalogError';
    this.code = code;
  }
}

// Protocol Diagnostic shape: { code, severityType, message } plus optional
// evidence. Classification fields deliberately end with Type (R7).
export function diagnostic(code, severityType, message, evidence) {
  const record = { code, severityType, message };
  if (evidence !== undefined) record.evidence = evidence;
  return record;
}

export function ok(value) {
  return { statusType: 'Ok', value };
}

export function rejected(code, message) {
  return { statusType: 'Rejected', diagnostics: [diagnostic(code, 'Error', message)] };
}

export function rejectionOf(diagnostics) {
  return { statusType: 'Rejected', diagnostics };
}

export function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function compareDiagnostics(left, right) {
  const byCode = compareText(left.code ?? '', right.code ?? '');
  if (byCode !== 0) return byCode;
  return compareText(left.message ?? '', right.message ?? '');
}

export function sortDiagnostics(list) {
  return [...list].sort(compareDiagnostics);
}

export function dedupeDiagnostics(list) {
  const seen = new Map();
  for (const item of list) {
    const key = `${item.code}\u0000${item.message}`;
    if (!seen.has(key)) seen.set(key, item);
  }
  return sortDiagnostics([...seen.values()]);
}

// A logical path is endpoint relative and uses forward slashes. Both adapters and
// the scanner share this one definition, so "safe" never means two things.
export function assertLogicalPath(value, options = {}) {
  const allowRoot = options.allowRoot === true;
  if (typeof value !== 'string') {
    throw new CatalogError('UnsafeRelativePath', 'a logical path must be a string');
  }
  if (value.length === 0) {
    if (allowRoot) return '';
    throw new CatalogError('UnsafeRelativePath', 'a logical file path must not be empty');
  }
  if (value.includes('\u0000')) {
    throw new CatalogError('UnsafeRelativePath', 'a logical path must not contain a null character');
  }
  if (value.includes('\\')) {
    throw new CatalogError('UnsafeRelativePath', 'a logical path uses forward slashes only');
  }
  if (value.startsWith('/')) {
    throw new CatalogError('UnsafeRelativePath', 'a logical path must be endpoint relative');
  }
  if (/^[A-Za-z]:/.test(value)) {
    throw new CatalogError('UnsafeRelativePath', 'a logical path must not start with a drive letter');
  }
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '') {
      throw new CatalogError('UnsafeRelativePath', 'a logical path must not contain an empty segment');
    }
    if (segment === '.' || segment === '..') {
      throw new CatalogError('UnsafeRelativePath', 'a logical path must not contain a relative segment');
    }
  }
  return segments.join('/');
}

// A declared reference is author data such as "../shared/wood.material.json".
// Relative segments are allowed only while they stay inside the endpoint root;
// anything that would leave it is refused, never silently clamped.
export function resolveDeclaredReference(baseDirectory, reference) {
  const base = assertLogicalPath(baseDirectory, { allowRoot: true });
  if (typeof reference !== 'string' || reference.length === 0) {
    throw new CatalogError('UnsafeRelativePath', 'a declared reference must be a non-empty string');
  }
  if (reference.includes('\u0000')) {
    throw new CatalogError('UnsafeRelativePath', 'a declared reference must not contain a null character');
  }
  if (reference.includes('\\')) {
    throw new CatalogError('EscapingReference', 'a declared reference uses forward slashes only');
  }
  if (reference.startsWith('/')) {
    throw new CatalogError('EscapingReference', 'a declared reference must be endpoint relative');
  }
  if (/^[A-Za-z]:/.test(reference)) {
    throw new CatalogError('EscapingReference', 'a declared reference must not start with a drive letter');
  }
  const segments = base === '' ? [] : base.split('/');
  for (const segment of reference.split('/')) {
    if (segment === '') {
      throw new CatalogError('UnsafeRelativePath', 'a declared reference must not contain an empty segment');
    }
    if (segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) {
        throw new CatalogError('EscapingReference', 'a declared reference escapes the endpoint root');
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  if (segments.length === 0) {
    throw new CatalogError('UnsafeRelativePath', 'a declared reference resolves to the endpoint root');
  }
  return segments.join('/');
}

function rootPrefix(realRoot) {
  return realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
}

// Read-only adapter over one local directory tree. The factory returns a Result
// because a misconfigured root must surface as a structured failure on the spot;
// pretending it was an empty endpoint would let a missing bank look like "no
// assets found", which is exactly the silent success this port forbids.
export function createLocalFileRepository(config = {}) {
  const settings = config !== null && typeof config === 'object' ? config : {};
  const endpointId = settings.endpointId;
  if (typeof endpointId !== 'string' || !ENDPOINT_ID_PATTERN.test(endpointId)) {
    return rejected('InvalidEndpointId', 'endpointId must be a protocol Id such as "asset-bank"');
  }
  const rootDir = settings.rootDir;
  if (typeof rootDir !== 'string' || rootDir.length === 0) {
    return rejected('CatalogRootUnavailable', `endpoint "${endpointId}" has no configured root`);
  }

  let realRoot;
  try {
    realRoot = realpathSync(rootDir);
    if (!statSync(realRoot).isDirectory()) {
      return rejected('CatalogRootUnavailable', `endpoint "${endpointId}" root is not a directory`);
    }
    readdirSync(realRoot);
  } catch {
    return rejected('CatalogRootUnavailable', `endpoint "${endpointId}" root is missing or unreadable`);
  }
  const prefix = rootPrefix(realRoot);

  const contains = (candidate) => candidate === realRoot || candidate.startsWith(prefix);

  const resolveTarget = (logicalPath) => {
    const absolute = logicalPath === '' ? realRoot : join(realRoot, ...logicalPath.split('/'));
    let real;
    try {
      real = realpathSync(absolute);
    } catch {
      return rejected('PathNotFound', `"${logicalPath || '.'}" does not exist under endpoint "${endpointId}"`);
    }
    if (!contains(real)) {
      return rejected('SymlinkEscape', `"${logicalPath || '.'}" resolves outside endpoint "${endpointId}"`);
    }
    return ok(real);
  };

  const repository = {
    endpointId,
    portVersion: REPOSITORY_PORT_VERSION,

    async probe() {
      try {
        const real = realpathSync(realRoot);
        if (!contains(real) || !statSync(real).isDirectory()) {
          return rejected('CatalogRootUnavailable', `endpoint "${endpointId}" root is no longer a directory`);
        }
        readdirSync(real);
        return ok({ endpointId });
      } catch {
        return rejected('CatalogRootUnavailable', `endpoint "${endpointId}" root is missing or unreadable`);
      }
    },

    async listDirectory(relativePath = '') {
      let logical;
      try {
        logical = assertLogicalPath(relativePath, { allowRoot: true });
      } catch (error) {
        if (error instanceof CatalogError) return rejectionOf([diagnostic(error.code, 'Error', error.message)]);
        throw error;
      }
      const target = resolveTarget(logical);
      if (target.statusType !== 'Ok') return target;
      let stats;
      try {
        stats = statSync(target.value);
      } catch {
        return rejected('PathNotFound', `"${logical || '.'}" does not exist under endpoint "${endpointId}"`);
      }
      if (!stats.isDirectory()) {
        return rejected('NotADirectory', `"${logical || '.'}" is not a directory under endpoint "${endpointId}"`);
      }
      let dirents;
      try {
        dirents = readdirSync(target.value, { withFileTypes: true });
      } catch {
        return rejected('PathUnreadable', `"${logical || '.'}" is unreadable under endpoint "${endpointId}"`);
      }
      dirents.sort((left, right) => compareText(left.name, right.name));

      const entries = [];
      const diagnostics = [];
      for (const dirent of dirents) {
        const childLogical = logical === '' ? dirent.name : `${logical}/${dirent.name}`;
        let entryType = null;
        if (dirent.isSymbolicLink()) {
          // A link is allowed only while its target stays inside the endpoint, so
          // an escaping link can never be read through the catalog.
          let childReal;
          try {
            childReal = realpathSync(join(target.value, dirent.name));
          } catch {
            diagnostics.push(diagnostic('UnresolvableLink', 'Warning', `link "${childLogical}" under endpoint "${endpointId}" has no readable target and was skipped`));
            continue;
          }
          if (!contains(childReal)) {
            diagnostics.push(diagnostic('SymlinkEscape', 'Warning', `link "${childLogical}" under endpoint "${endpointId}" resolves outside the root and was skipped`));
            continue;
          }
          let childStats;
          try {
            childStats = statSync(childReal);
          } catch {
            diagnostics.push(diagnostic('UnresolvableLink', 'Warning', `link "${childLogical}" under endpoint "${endpointId}" has no readable target and was skipped`));
            continue;
          }
          entryType = childStats.isDirectory() ? 'Directory' : childStats.isFile() ? 'File' : null;
        } else if (dirent.isDirectory()) {
          entryType = 'Directory';
        } else if (dirent.isFile()) {
          entryType = 'File';
        }
        if (entryType === null) continue;
        entries.push({ relativePath: childLogical, entryType });
      }
      return ok({ entries, diagnostics });
    },

    async readFile(relativePath) {
      let logical;
      try {
        logical = assertLogicalPath(relativePath);
      } catch (error) {
        if (error instanceof CatalogError) return rejectionOf([diagnostic(error.code, 'Error', error.message)]);
        throw error;
      }
      const target = resolveTarget(logical);
      if (target.statusType !== 'Ok') return target;
      let stats;
      try {
        stats = statSync(target.value);
      } catch {
        return rejected('PathNotFound', `"${logical}" does not exist under endpoint "${endpointId}"`);
      }
      if (!stats.isFile()) {
        return rejected('NotAFile', `"${logical}" is not a regular file under endpoint "${endpointId}"`);
      }
      let bytes;
      try {
        bytes = readFileSync(target.value);
      } catch {
        return rejected('PathUnreadable', `"${logical}" is unreadable under endpoint "${endpointId}"`);
      }
      return ok({ bytes, contentDigest: sha256Bytes(bytes), byteLength: bytes.byteLength });
    },
  };

  return ok(Object.freeze(repository));
}
