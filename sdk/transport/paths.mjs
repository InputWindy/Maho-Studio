// Workspace path rules for studio.operator/1.0 (PROTOCOL.md section 5).
//
// The host hands a plugin a private workspace root and the messages only carry
// relative locations. This module is the plugin side of that rule and is also
// used by the host worker launcher, so both ends read the same policy:
//
//   * forward slashes only, no backslash, no NUL, no drive letter, no leading
//     slash, no empty segment, no "." or "..", no wildcard, no stream colon;
//   * Windows reserved device names are refused even on other platforms, since a
//     workspace may be moved between hosts;
//   * a resolved path must stay inside the workspace root and must not traverse
//     a symbolic link or junction, and its deepest existing ancestor must
//     resolve inside the real workspace root.
//
// The module is deliberately independent of host/authority/workspace_isolation.mjs:
// the SDK may not import the host layer, and the plugin-visible copy must be
// reviewable on its own. The host keeps its stricter writable-tree policy for
// the candidate seal; this module only answers "may this relative location be
// named inside this workspace".

import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isValidDigest } from '../../src/core/validators.mjs';
import { JSONRPC_ERRORS, TransportError } from './errors.mjs';

export const MAX_RELATIVE_PATH_LENGTH = 1024;
export const STAGING_DIRECTORY = 'staging';
export const STAGING_CONTENT_DIRECTORY = 'sha256';
export const DIGEST_PREFIX = 'sha256:';

const DRIVE_PATTERN = /^[A-Za-z]:/;
const SEGMENT_PATTERN = /^[^\\/:*?"<>|\u0000-\u001f]+$/;
const RESERVED_DEVICE_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

function pathFailure(message, details) {
  return new TransportError(JSONRPC_ERRORS.INVALID_PARAMS, 'WorkspacePath', message, {
    fatal: false,
    details: details ?? null,
  });
}

export function checkRelativePath(value, label = 'path') {
  if (typeof value !== 'string' || value.length === 0) {
    return pathFailure(`${label} must be a non-empty string`);
  }
  if (value.length > MAX_RELATIVE_PATH_LENGTH) {
    return pathFailure(`${label} is longer than ${MAX_RELATIVE_PATH_LENGTH} characters`);
  }
  if (value.includes('\u0000')) return pathFailure(`${label} contains a NUL character`);
  if (value.includes('\\')) return pathFailure(`${label} must use "/" separators`);
  if (value.startsWith('/')) return pathFailure(`${label} must be relative`);
  if (DRIVE_PATTERN.test(value)) return pathFailure(`${label} must not start with a drive letter`);
  if (value.endsWith('/')) return pathFailure(`${label} must not end with "/"`);
  for (const segment of value.split('/')) {
    if (segment === '') return pathFailure(`${label} has an empty segment`);
    if (segment === '.' || segment === '..') return pathFailure(`${label} has a "${segment}" segment`);
    if (!SEGMENT_PATTERN.test(segment)) {
      return pathFailure(`${label} has a segment with a forbidden character`);
    }
    const stem = segment.split('.')[0].toLowerCase();
    if (RESERVED_DEVICE_NAMES.has(stem)) {
      return pathFailure(`${label} uses the reserved device name "${segment}"`);
    }
  }
  return null;
}

export function isRelativePath(value) {
  return checkRelativePath(value) === null;
}

export function assertRelativePath(value, label = 'path') {
  const failure = checkRelativePath(value, label);
  if (failure !== null) throw failure;
  return value;
}

function isInside(root, candidate) {
  const rest = relative(root, candidate);
  if (rest === '') return true;
  if (rest.startsWith('..')) return false;
  if (isAbsolute(rest)) return false;
  return true;
}

// Reject a path that traverses a symbolic link or junction, and reject a path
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
      throw pathFailure(`${label} cannot be inspected`);
    }
    if (stats.isSymbolicLink()) {
      throw new TransportError(JSONRPC_ERRORS.INVALID_PARAMS, 'WorkspacePath', `${label} traverses a symbolic link or junction`, {
        fatal: false,
      });
    }
  }
  let probe = absolute;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  let realRoot;
  let realProbe;
  try {
    realRoot = realpathSync(root);
    realProbe = realpathSync(probe);
  } catch {
    throw pathFailure(`${label} cannot be resolved against the workspace root`);
  }
  if (!isInside(realRoot, realProbe)) {
    throw new TransportError(JSONRPC_ERRORS.INVALID_PARAMS, 'WorkspacePath', `${label} resolves outside the workspace`, {
      fatal: false,
    });
  }
}

/**
 * Resolve a workspace-relative location to an absolute path inside `root`.
 *
 * The root itself must already exist; every intermediate ancestor that exists is
 * inspected for a link escape.
 */
export function resolveWorkspacePath(root, relativePath, label = 'path') {
  if (typeof root !== 'string' || root.length === 0 || !isAbsolute(root)) {
    throw pathFailure(`${label} needs an absolute workspace root`);
  }
  assertRelativePath(relativePath, label);
  let rootStats;
  try {
    rootStats = statSync(root);
  } catch {
    throw pathFailure(`${label} cannot be mounted: the workspace root is not readable`);
  }
  if (!rootStats.isDirectory()) throw pathFailure(`${label} cannot be mounted: the workspace root is not a directory`);
  const absolute = join(root, ...relativePath.split('/'));
  if (!isInside(root, absolute)) throw pathFailure(`${label} escapes the workspace`);
  assertNoLinkEscape(root, absolute, label);
  return absolute;
}

export function hexOfContent(content, label = 'content') {
  if (!isValidDigest(content)) {
    throw new TransportError(
      JSONRPC_ERRORS.INVALID_PARAMS,
      'StagingLayout',
      `${label} must be "sha256:" followed by 64 lowercase hex digits`,
      { fatal: false },
    );
  }
  return content.slice(DIGEST_PREFIX.length);
}

/** The one accepted staging location of a main artifact: staging/sha256/<hex>. */
export function stagingPathForContent(content, staging = STAGING_DIRECTORY) {
  assertRelativePath(staging, 'workspace.staging');
  return `${staging}/${STAGING_CONTENT_DIRECTORY}/${hexOfContent(content)}`;
}

/**
 * Verify that `relativePath` is exactly `staging/sha256/<hex>` and return the
 * content digest it names, or null when the path is not a staging location.
 */
export function contentForStagingPath(relativePath, staging = STAGING_DIRECTORY) {
  if (typeof relativePath !== 'string') return null;
  const prefix = `${staging}/${STAGING_CONTENT_DIRECTORY}/`;
  if (!relativePath.startsWith(prefix)) return null;
  const hex = relativePath.slice(prefix.length);
  if (!/^[0-9a-f]{64}$/.test(hex)) return null;
  return `${DIGEST_PREFIX}${hex}`;
}

/** Refuse a staging declaration that is not the frozen layout. */
export function assertStagingLayout(relativePath, staging = STAGING_DIRECTORY, label = 'artifact path') {
  const named = contentForStagingPath(relativePath, staging);
  if (named === null) {
    throw new TransportError(
      JSONRPC_ERRORS.INVALID_PARAMS,
      'StagingLayout',
      `${label} must be "${staging}/${STAGING_CONTENT_DIRECTORY}/<64 hex digits>"`,
      { fatal: false },
    );
  }
  return named;
}

/** Normalize a workspace record's staging directory, defaulting to "staging". */
export function stagingDirectoryOf(workspace) {
  const staging = workspace && typeof workspace.staging === 'string' ? workspace.staging : STAGING_DIRECTORY;
  assertRelativePath(staging, 'workspace.staging');
  return staging;
}

export { isInside };
