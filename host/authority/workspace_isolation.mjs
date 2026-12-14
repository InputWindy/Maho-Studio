// Isolated per-attempt write sets, immutable baseline snapshots and candidate
// sealing.
//
// One attempt gets one directory tree:
//
//   <root>/<attemptId>/work       writable candidate tree, further restricted
//                                 by the declared allowedWritePaths
//   <root>/<attemptId>/baseline   read-only snapshot of every protected
//                                 original, plus its recorded SHA-256
//   <root>/<attemptId>/meta       host-private bookkeeping (workspace, seal)
//
// Nothing here ever writes to a source original. Two attempts that mount the
// same originals therefore cannot disturb each other, and sealing re-reads each
// original to prove the digest it recorded at mount time still holds.
//
// Path policy: every write is a POSIX-relative path resolved inside work/. A
// path is refused when it is absolute, carries a drive letter, uses `..` or an
// empty segment, names a reserved device, resolves through a symbolic link or
// junction, or falls outside the declared allowedWritePaths. Sealing repeats
// the allowed-set check over the whole tree, so bytes written behind this
// module's back are still refused.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonicalDigest, canonicalize, sha256Bytes } from '../../src/core/canonical.mjs';
import { isValidId } from '../../src/core/validators.mjs';
import { ISOLATION_SCHEMA, SEAL_SCHEMA, WORKSPACE_LAYOUT } from '../../src/coordination/ports.mjs';
import { byPath, compareText, nowIso, ok, rejected } from '../../src/coordination/support.mjs';

const DRIVE_PATTERN = /^[A-Za-z]:/;
// A segment may not carry a separator, a drive separator, a stream separator,
// a wildcard or a control character.
const SEGMENT_PATTERN = /^[^\\/:*?"<>|\u0000-\u001f]+$/;
const RESERVED_DEVICE_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);
const MAX_PATH_LENGTH = 1024;

export class IsolationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'IsolationError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new IsolationError(code, message);
}

function realpathOf(value) {
  return realpathSync(value);
}

function toRejection(error) {
  if (error instanceof IsolationError) return rejected(error.code, error.message);
  throw error;
}

export function assertSafeRelativePath(value, label = 'path') {
  if (typeof value !== 'string' || value.length === 0) {
    fail('isolation.path', `${label} must be a non-empty string`);
  }
  if (value.length > MAX_PATH_LENGTH) {
    fail('isolation.path-length', `${label} is longer than ${MAX_PATH_LENGTH} characters`);
  }
  if (value.includes('\u0000')) fail('isolation.path-null', `${label} contains a NUL character`);
  if (value.includes('\\')) fail('isolation.path-separator', `${label} must use "/" separators`);
  if (value.startsWith('/')) fail('isolation.path-absolute', `${label} must be relative`);
  if (DRIVE_PATTERN.test(value)) fail('isolation.path-drive', `${label} must not start with a drive letter`);
  if (value.endsWith('/')) fail('isolation.path-empty-segment', `${label} must not end with "/"`);
  for (const segment of value.split('/')) {
    if (segment === '') fail('isolation.path-empty-segment', `${label} has an empty segment`);
    if (segment === '.' || segment === '..') {
      fail('isolation.path-traversal', `${label} has a "${segment}" segment`);
    }
    if (!SEGMENT_PATTERN.test(segment)) {
      fail('isolation.path-character', `${label} has a segment with a forbidden character`);
    }
    const stem = segment.split('.')[0].toLowerCase();
    if (RESERVED_DEVICE_NAMES.has(stem)) {
      fail('isolation.path-reserved', `${label} uses the reserved device name "${segment}"`);
    }
  }
  return value;
}

function isInside(root, candidate) {
  const rest = relative(root, candidate);
  if (rest === '') return true;
  if (rest.startsWith('..')) return false;
  if (isAbsolute(rest)) return false;
  return true;
}

// Reject a path that traverses a symbolic link or a junction, and reject a path
// whose deepest existing ancestor resolves outside the real workspace root.
function assertNoLinkEscape(root, absolute, label) {
  let current = root;
  for (const segment of relative(root, absolute).split(sep)) {
    if (segment === '') continue;
    current = join(current, segment);
    let stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
    if (stats.isSymbolicLink()) {
      fail('isolation.symlink-escape', `${label} traverses a symbolic link or junction`);
    }
  }
  let probe = absolute;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realRoot = realpathOf(root);
  const realProbe = realpathOf(probe);
  if (!isInside(realRoot, realProbe)) {
    fail('isolation.symlink-escape', `${label} resolves outside the workspace`);
  }
}

function resolveInside(root, relativePath, label) {
  assertSafeRelativePath(relativePath, label);
  const absolute = join(root, ...relativePath.split('/'));
  if (!isInside(root, absolute)) fail('isolation.path-escape', `${label} escapes the workspace`);
  assertNoLinkEscape(root, absolute, label);
  return absolute;
}

function toBytes(content, label) {
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (content instanceof Uint8Array) return Buffer.from(content);
  if (content instanceof ArrayBuffer) return Buffer.from(new Uint8Array(content));
  fail('isolation.content', `${label} must be a string, a Uint8Array or an ArrayBuffer`);
  return null;
}

function toBuffer(content) {
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (content instanceof Uint8Array) return Buffer.from(content);
  if (content instanceof ArrayBuffer) return Buffer.from(new Uint8Array(content));
  return null;
}

function listTree(root) {
  const entries = [];
  const walk = (directory, prefix) => {
    for (const dirent of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, dirent.name);
      const entryPath = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`;
      const stats = lstatSync(absolute);
      if (stats.isSymbolicLink()) {
        fail('isolation.symlink-escape', `${entryPath} is a symbolic link or junction`);
      }
      if (stats.isDirectory()) {
        walk(absolute, entryPath);
        continue;
      }
      if (!stats.isFile()) fail('isolation.unsupported-entry', `${entryPath} is not a regular file`);
      const bytes = readFileSync(absolute);
      entries.push({ path: entryPath, digest: sha256Bytes(bytes), bytes: bytes.length });
    }
  };
  walk(root, '');
  entries.sort(byPath);
  return entries;
}

function diffTrees(baseline, files) {
  const before = new Map(baseline.map((entry) => [entry.path, entry.digest]));
  const after = new Map(files.map((entry) => [entry.path, entry.digest]));
  const paths = Array.from(new Set([...before.keys(), ...after.keys()])).sort(compareText);
  const changeSet = [];
  for (const path of paths) {
    const beforeDigest = before.get(path) ?? null;
    const afterDigest = after.get(path) ?? null;
    if (beforeDigest === afterDigest) continue;
    const changeType = beforeDigest === null ? 'Added' : afterDigest === null ? 'Removed' : 'Modified';
    changeSet.push({ path, changeType, before: beforeDigest, after: afterDigest });
  }
  return changeSet;
}

function isWithinAllowed(allowed, path) {
  return allowed.some((entry) => path === entry || path.startsWith(`${entry}/`));
}

function outsideAllowedViolations(allowed, baseline, files) {
  const baselineByPath = new Map(baseline.map((entry) => [entry.path, entry]));
  const filesByPath = new Map(files.map((entry) => [entry.path, entry]));
  const violations = [];
  for (const entry of files) {
    if (isWithinAllowed(allowed, entry.path)) continue;
    const original = baselineByPath.get(entry.path);
    if (!original) violations.push(`${entry.path} was added outside the allowed write set`);
    else if (original.digest !== entry.digest) violations.push(`${entry.path} was modified outside the allowed write set`);
  }
  for (const entry of baseline) {
    if (isWithinAllowed(allowed, entry.path)) continue;
    if (!filesByPath.has(entry.path)) violations.push(`${entry.path} was removed outside the allowed write set`);
  }
  return violations;
}

function sameTree(left, right) {
  if (!Array.isArray(right) || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (!b || typeof b !== 'object') return false;
    if (a.path !== b.path || a.digest !== b.digest || a.bytes !== b.bytes) return false;
  }
  return true;
}

function normalizeAllowedPaths(value) {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) fail('isolation.allowed-paths', 'allowedWritePaths must be an array');
  const seen = new Set();
  for (const [index, entry] of value.entries()) {
    assertSafeRelativePath(entry, `allowedWritePaths[${index}]`);
    if (seen.has(entry)) fail('isolation.allowed-paths', `allowedWritePaths repeats "${entry}"`);
    seen.add(entry);
  }
  return Object.freeze([...value].sort(compareText));
}

function normalizeBaseline(value, sourceRoot) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('isolation.baseline', 'baseline must be an array');
  const seen = new Set();
  const entries = [];
  for (const [index, raw] of value.entries()) {
    if (raw === null || typeof raw !== 'object') fail('isolation.baseline', `baseline[${index}] must be an object`);
    const relativePath = raw.relativePath;
    assertSafeRelativePath(relativePath, `baseline[${index}].relativePath`);
    if (seen.has(relativePath)) fail('isolation.baseline', `baseline repeats "${relativePath}"`);
    seen.add(relativePath);
    const hasSource = typeof raw.sourcePath === 'string' && raw.sourcePath.length > 0;
    const hasContent = raw.content !== undefined;
    if (hasSource === hasContent) {
      fail('isolation.baseline', `baseline[${index}] must carry exactly one of sourcePath or content`);
    }
    if (hasSource) {
      const sourcePath = resolve(sourceRoot, raw.sourcePath);
      let stats;
      try {
        stats = statSync(sourcePath);
      } catch (error) {
        fail('isolation.baseline-missing', `baseline[${index}].sourcePath cannot be read (${error.code})`);
      }
      if (!stats.isFile()) fail('isolation.baseline-missing', `baseline[${index}].sourcePath is not a regular file`);
      entries.push({ relativePath, sourceType: 'Copy', sourcePath });
      continue;
    }
    const bytes = toBuffer(raw.content);
    if (bytes === null) fail('isolation.baseline', `baseline[${index}].content must be a string or bytes`);
    entries.push({ relativePath, sourceType: 'Inline', bytes });
  }
  return entries;
}

export function createIsolationAuthority(options = {}) {
  const rootOption = options.rootDir;
  if (typeof rootOption !== 'string' || rootOption.length === 0) {
    throw new TypeError('createIsolationAuthority requires a non-empty rootDir');
  }
  const sourceRoot = typeof options.sourceRoot === 'string' && options.sourceRoot.length > 0
    ? resolve(options.sourceRoot)
    : process.cwd();
  mkdirSync(rootOption, { recursive: true });
  const rootDir = realpathOf(rootOption);
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();

  function attemptRoot(attemptId) {
    if (!isValidId(attemptId)) fail('isolation.attempt-id', 'attemptId must be an ASCII identifier');
    return join(rootDir, attemptId);
  }

  function resolveWritable(workspace, relativePath) {
    const absolute = resolveInside(workspace.workPath, relativePath, `write "${relativePath}"`);
    if (!isWithinAllowed(workspace.allowedWritePaths, relativePath)) {
      fail(
        'isolation.path-not-allowed',
        `write "${relativePath}" is outside the declared allowedWritePaths (${workspace.allowedWritePaths.join(', ') || 'none'})`,
      );
    }
    return absolute;
  }

  function originalsMismatch(workspace) {
    const mismatched = [];
    for (const original of workspace.originals) {
      if (original.sourceType !== 'Copy') continue;
      let bytes;
      try {
        bytes = readFileSync(original.sourcePath);
      } catch {
        mismatched.push(`${original.relativePath} is no longer readable`);
        continue;
      }
      if (sha256Bytes(bytes) !== original.digest) mismatched.push(original.relativePath);
    }
    return mismatched;
  }

  function createWorkspace(request = {}) {
    try {
      if (request === null || typeof request !== 'object') {
        return rejected('isolation.request', 'createWorkspace expects a request object');
      }
      const attemptId = request.attemptId;
      const root = attemptRoot(attemptId);
      const allowedWritePaths = normalizeAllowedPaths(request.allowedWritePaths);
      const baseline = normalizeBaseline(request.baseline, sourceRoot);
      if (existsSync(root)) {
        return rejected('isolation.attempt-exists', `the workspace for attempt ${attemptId} already exists`);
      }
      mkdirSync(join(root, WORKSPACE_LAYOUT.work), { recursive: true });
      mkdirSync(join(root, WORKSPACE_LAYOUT.baseline), { recursive: true });
      mkdirSync(join(root, WORKSPACE_LAYOUT.meta), { recursive: true });
      const originals = [];
      for (const entry of baseline) {
        const bytes = entry.sourceType === 'Copy' ? readFileSync(entry.sourcePath) : entry.bytes;
        const digest = sha256Bytes(bytes);
        const baselineTarget = resolveInside(
          join(root, WORKSPACE_LAYOUT.baseline),
          entry.relativePath,
          `baseline "${entry.relativePath}"`,
        );
        const workTarget = resolveInside(
          join(root, WORKSPACE_LAYOUT.work),
          entry.relativePath,
          `mount "${entry.relativePath}"`,
        );
        mkdirSync(dirname(baselineTarget), { recursive: true });
        mkdirSync(dirname(workTarget), { recursive: true });
        writeFileSync(baselineTarget, bytes);
        writeFileSync(workTarget, bytes);
        if (sha256Bytes(readFileSync(workTarget)) !== digest) {
          fail('isolation.mount-mismatch', `the mounted copy of "${entry.relativePath}" does not match the original`);
        }
        originals.push(Object.freeze({
          relativePath: entry.relativePath,
          digest,
          bytes: bytes.length,
          sourceType: entry.sourceType,
          sourcePath: entry.sourcePath ?? null,
        }));
      }
      const createdAt = nowIso(clock());
      const workspace = Object.freeze({
        schema: ISOLATION_SCHEMA,
        attemptId,
        rootPath: root,
        workPath: join(root, WORKSPACE_LAYOUT.work),
        baselinePath: join(root, WORKSPACE_LAYOUT.baseline),
        metaPath: join(root, WORKSPACE_LAYOUT.meta),
        createdAt,
        allowedWritePaths,
        originals: Object.freeze(originals),
      });
      const meta = {
        schema: ISOLATION_SCHEMA,
        attemptId,
        createdAt,
        allowedWritePaths,
        baseline: originals.map((entry) => ({
          path: entry.relativePath,
          digest: entry.digest,
          bytes: entry.bytes,
        })),
        originals: originals.map((entry) => ({
          path: entry.relativePath,
          digest: entry.digest,
          sourceType: entry.sourceType,
        })),
      };
      writeFileSync(join(workspace.metaPath, 'workspace.json'), `${canonicalize(meta)}\n`);
      return ok(workspace);
    } catch (error) {
      return toRejection(error);
    }
  }

  function writeFile(workspace, relativePath, content) {
    try {
      const absolute = resolveWritable(workspace, relativePath);
      const bytes = toBytes(content, `write "${relativePath}"`);
      mkdirSync(dirname(absolute), { recursive: true });
      assertNoLinkEscape(workspace.workPath, absolute, `write "${relativePath}"`);
      writeFileSync(absolute, bytes);
      return ok({ path: relativePath, digest: sha256Bytes(bytes), bytes: bytes.length });
    } catch (error) {
      return toRejection(error);
    }
  }

  function readFile(workspace, relativePath) {
    try {
      const absolute = resolveInside(workspace.workPath, relativePath, `read "${relativePath}"`);
      const bytes = readFileSync(absolute);
      return ok({ path: relativePath, digest: sha256Bytes(bytes), bytes: bytes.length, content: bytes });
    } catch (error) {
      return toRejection(error);
    }
  }

  function removeFile(workspace, relativePath) {
    try {
      const absolute = resolveWritable(workspace, relativePath);
      unlinkSync(absolute);
      return ok({ path: relativePath });
    } catch (error) {
      return toRejection(error);
    }
  }

  function listFiles(workspace) {
    try {
      return ok(listTree(workspace.workPath));
    } catch (error) {
      return toRejection(error);
    }
  }

  function verifyOriginals(workspace) {
    try {
      const mismatched = originalsMismatch(workspace);
      if (mismatched.length > 0) {
        return rejected(
          'isolation.original-modified',
          `a protected original changed while the attempt was running: ${mismatched.slice(0, 5).join(', ')}`,
        );
      }
      return ok({ checked: workspace.originals.length });
    } catch (error) {
      return toRejection(error);
    }
  }

  function sealCandidate(workspace) {
    try {
      const mismatched = originalsMismatch(workspace);
      if (mismatched.length > 0) {
        return rejected(
          'isolation.original-modified',
          `a protected original changed while the attempt was running: ${mismatched.slice(0, 5).join(', ')}`,
        );
      }
      const files = listTree(workspace.workPath);
      const baseline = listTree(workspace.baselinePath);
      const violations = outsideAllowedViolations(workspace.allowedWritePaths, baseline, files);
      if (violations.length > 0) {
        return rejected(
          'isolation.outside-writes',
          `the candidate contains writes outside the allowed write set: ${violations.slice(0, 5).join('; ')}`,
        );
      }
      const changeSet = diffTrees(baseline, files);
      const changedPaths = changeSet.map((entry) => entry.path);
      const changeSetDigest = canonicalDigest(changeSet);
      const sealedAt = nowIso(clock());
      const manifest = {
        schema: SEAL_SCHEMA,
        attemptId: workspace.attemptId,
        sealed: true,
        sealedAt,
        allowedWritePaths: workspace.allowedWritePaths,
        baseline,
        files,
        changeSet,
        changedPaths,
        changeSetDigest,
      };
      const seal = { ...manifest, manifestDigest: canonicalDigest(manifest) };
      writeFileSync(join(workspace.metaPath, 'seal.json'), `${canonicalize(seal)}\n`);
      return ok(seal);
    } catch (error) {
      return toRejection(error);
    }
  }

  // Re-verify a stored seal from durable state alone: no live handle, no
  // closure, no in-process cache. This is the port the resource authority calls
  // immediately before it advances a revision.
  function verifySeal(seal) {
    try {
      if (seal === null || typeof seal !== 'object') {
        return rejected('candidate.malformed', 'the stored seal is not an object');
      }
      if (seal.sealed !== true) return rejected('candidate.unsealed', 'the candidate was never sealed');
      if (!isValidId(seal.attemptId)) {
        return rejected('candidate.malformed', 'the stored seal has no valid attemptId');
      }
      if (!Array.isArray(seal.allowedWritePaths) || !Array.isArray(seal.baseline) || !Array.isArray(seal.files)) {
        return rejected('candidate.malformed', 'the stored seal has no allowedWritePaths, baseline or files list');
      }
      const root = attemptRoot(seal.attemptId);
      if (!existsSync(root)) {
        return rejected('candidate.workspace-missing', `the workspace for attempt ${seal.attemptId} no longer exists`);
      }
      const files = listTree(join(root, WORKSPACE_LAYOUT.work));
      const baseline = listTree(join(root, WORKSPACE_LAYOUT.baseline));
      const violations = outsideAllowedViolations(seal.allowedWritePaths, baseline, files);
      if (violations.length > 0) {
        return rejected(
          'candidate.outside-writes',
          `the sealed candidate now carries writes outside its allowed write set: ${violations.slice(0, 5).join('; ')}`,
        );
      }
      if (!sameTree(files, seal.files)) {
        return rejected('candidate.tampered', 'the candidate work tree differs from the sealed manifest');
      }
      if (!sameTree(baseline, seal.baseline)) {
        return rejected('candidate.tampered', 'the baseline snapshot differs from the sealed manifest');
      }
      const changeSet = diffTrees(baseline, files);
      const changedPaths = changeSet.map((entry) => entry.path);
      const changeSetDigest = canonicalDigest(changeSet);
      const manifest = {
        schema: SEAL_SCHEMA,
        attemptId: seal.attemptId,
        sealed: true,
        sealedAt: seal.sealedAt,
        allowedWritePaths: seal.allowedWritePaths,
        baseline,
        files,
        changeSet,
        changedPaths,
        changeSetDigest,
      };
      if (canonicalDigest(manifest) !== seal.manifestDigest) {
        return rejected('candidate.tampered', 'the seal manifest digest does not match the bytes on disk');
      }
      if (changeSetDigest !== seal.changeSetDigest) {
        return rejected('candidate.tampered', 'the seal change-set digest does not match the bytes on disk');
      }
      return ok(seal);
    } catch (error) {
      return toRejection(error);
    }
  }

  function disposeWorkspace(workspace) {
    try {
      if (workspace === null || typeof workspace !== 'object' || !isValidId(workspace.attemptId)) {
        return rejected('isolation.workspace', 'disposeWorkspace expects a workspace record');
      }
      const expected = join(rootDir, workspace.attemptId);
      if (workspace.rootPath !== expected || !isInside(rootDir, expected) || expected === rootDir) {
        return rejected('isolation.workspace-mismatch', 'the workspace root is not the one this authority created');
      }
      rmSync(expected, { recursive: true, force: true });
      return ok({ attemptId: workspace.attemptId });
    } catch (error) {
      return toRejection(error);
    }
  }

  return Object.freeze({
    rootDir,
    createWorkspace,
    writeFile,
    readFile,
    removeFile,
    listFiles,
    verifyOriginals,
    sealCandidate,
    verifySeal,
    disposeWorkspace,
  });
}
