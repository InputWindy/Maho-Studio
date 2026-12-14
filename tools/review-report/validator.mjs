// Boundary checks for the C14 comparison report.
//
// Two jobs live here and nothing else does:
//   1. an asset reference is safe (repository-relative, contained, an allowed
//      still-image format) and its real bytes match the declared digest;
//   2. an emitted document carries no machine path, no credential and no
//      network reference.
//
// Every failure is a stable diagnostic code. Callers aggregate diagnostics; a
// thrown `ReviewReportError` is reserved for "this input can never be packed".

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sha256Bytes } from '../../src/core/canonical.mjs';
import { isSafeUInt, isValidDigest } from '../../src/core/validators.mjs';
import { findMachinePaths, sanitizeValue } from '../../src/evidence/bundle.mjs';
import { ALLOWED_IMAGE_TYPES, SEVERITY_TYPE } from './constants.mjs';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_PATH_CHARACTER = /[<>"|?*\u0000]/;
const DRIVE_PREFIX = /^[A-Za-z]:/;

export class ReviewReportError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ReviewReportError';
    this.code = code;
    this.details = details;
  }
}

export function errorDiagnostic(code, message, details = {}) {
  return { code, severityType: SEVERITY_TYPE.error, message, ...details };
}

export function warningDiagnostic(code, message, details = {}) {
  return { code, severityType: SEVERITY_TYPE.warning, message, ...details };
}

export function infoDiagnostic(code, message, details = {}) {
  return { code, severityType: SEVERITY_TYPE.info, message, ...details };
}

export function countErrors(diagnostics) {
  return diagnostics.filter((entry) => entry.severityType === SEVERITY_TYPE.error).length;
}

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function requireToken(value, label, pattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ReviewReportError('report.identifier', `${label} must be a non-empty string`);
  }
  if (!pattern.test(value)) {
    throw new ReviewReportError(
      'report.identifier',
      `${label} must match ${pattern.source}; a comparison identity is a portable ASCII token, ` +
        'while human-readable wording belongs in a label',
    );
  }
  return value;
}

// A packed reference is always a forward-slash relative path with real
// segments. Backslashes, drive letters, UNC shares, `.`/`..`, stream names and
// control characters are refused before any file is opened.
export function normalizeAssetPath(value, label = 'assetPath') {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ReviewReportError('report.asset-path', `${label} must be a non-empty relative path`);
  }
  if (CONTROL_CHARACTER.test(value)) {
    throw new ReviewReportError('report.asset-path', `${label} contains a control character`);
  }
  if (value.includes('\\')) {
    throw new ReviewReportError('report.asset-path', `${label} must use forward slashes only`);
  }
  if (isAbsolute(value) || value.startsWith('/') || value.startsWith('//')) {
    throw new ReviewReportError('report.asset-path', `${label} must be relative to the request directory`);
  }
  if (DRIVE_PREFIX.test(value)) {
    throw new ReviewReportError('report.asset-path', `${label} must not start with a drive letter`);
  }
  if (FORBIDDEN_PATH_CHARACTER.test(value)) {
    throw new ReviewReportError('report.asset-path', `${label} contains a character no portable path allows`);
  }
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new ReviewReportError('report.asset-path', `${label} must not contain an empty, "." or ".." segment`);
    }
    if (segment.includes(':')) {
      throw new ReviewReportError('report.asset-path', `${label} must not contain a ":" stream separator`);
    }
    if (segment.endsWith(' ') || segment.endsWith('.')) {
      throw new ReviewReportError('report.asset-path', `${label} must not end a segment with a space or dot`);
    }
  }
  return segments.join('/');
}

export function extensionOf(value) {
  const name = value.split('/').pop();
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return '';
  return name.slice(dot).toLowerCase();
}

export function imageTypeOfPath(assetPath) {
  const extension = extensionOf(assetPath);
  const entry = ALLOWED_IMAGE_TYPES.find((candidate) => candidate.extension === extension);
  if (entry === undefined) {
    throw new ReviewReportError(
      'report.asset-format',
      `Only PNG, WebP and JPEG still images may be packed; ${JSON.stringify(extension || '(no extension)')} is refused`,
      { assetPath },
    );
  }
  return entry;
}

export function imageTypeOfMimeType(mimeType) {
  const entry = ALLOWED_IMAGE_TYPES.find((candidate) => candidate.mimeType === mimeType);
  if (entry === undefined) {
    throw new ReviewReportError(
      'report.asset-format',
      `Only PNG, WebP and JPEG still images may be packed; ${JSON.stringify(mimeType)} is refused`,
    );
  }
  return entry;
}

function pngDimensions(bytes) {
  if (bytes.length < 24) return { width: null, height: null };
  if (bytes.toString('latin1', 12, 16) !== 'IHDR') return { width: null, height: null };
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

// Magic-byte truth, never the file name. A rename from a project file or a log
// to `.png` fails here even when the extension looks approved.
export function detectImageType(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return null;
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const size = pngDimensions(buffer);
    return { mimeType: 'image/png', extension: '.png', width: size.width, height: size.height };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: 'image/jpeg', extension: '.jpg', width: null, height: null };
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return { mimeType: 'image/webp', extension: '.webp', width: null, height: null };
  }
  return null;
}

function finishVerification({ bytes, mimeType, sha256, byteLength, computed, assetPath, label }) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (byteLength !== undefined && byteLength !== null) {
    if (!isSafeUInt(byteLength)) {
      throw new ReviewReportError('report.asset-length', `${label} declares an invalid byte length`, { assetPath });
    }
    if (buffer.length !== byteLength) {
      throw new ReviewReportError(
        'report.asset-length',
        `${label} declares ${byteLength} bytes but the stored object is ${buffer.length} bytes`,
        { assetPath },
      );
    }
  }
  if (buffer.length === 0) {
    throw new ReviewReportError('report.asset-empty', `${label} has no bytes`, { assetPath });
  }
  if (sha256 !== undefined && sha256 !== null) {
    if (!isValidDigest(sha256)) {
      throw new ReviewReportError('report.asset-digest', `${label} declares an invalid digest`, { assetPath });
    }
    if (sha256 !== computed) {
      throw new ReviewReportError(
        'report.asset-digest',
        `${label} declares ${sha256} but the stored bytes hash to ${computed}`,
        { assetPath },
      );
    }
  }
  const detected = detectImageType(buffer);
  if (detected === null) {
    throw new ReviewReportError(
      'report.asset-format',
      `${label} is not a PNG, WebP or JPEG image; project files, logs and archives are refused`,
      { assetPath },
    );
  }
  if (mimeType !== undefined && mimeType !== null && mimeType !== detected.mimeType) {
    throw new ReviewReportError(
      'report.asset-mime',
      `${label} declares ${mimeType} but the bytes are ${detected.mimeType}`,
      { assetPath },
    );
  }
  if (assetPath !== undefined && assetPath !== null) {
    const expected = imageTypeOfPath(assetPath);
    if (expected.mimeType !== detected.mimeType) {
      throw new ReviewReportError(
        'report.asset-mime',
        `${label} has the extension ${expected.extension} but the bytes are ${detected.mimeType}`,
        { assetPath },
      );
    }
  }
  return {
    bytes: buffer,
    byteLength: buffer.length,
    sha256: computed,
    mimeType: detected.mimeType,
    width: detected.width,
    height: detected.height,
  };
}

export function verifyImageBytes(options) {
  const buffer = Buffer.isBuffer(options.bytes) ? options.bytes : Buffer.from(options.bytes ?? []);
  return finishVerification({
    ...options,
    bytes: buffer,
    computed: sha256Bytes(buffer),
  });
}

async function resolveContainedFile(baseDirectory, assetPath) {
  const resolvedBase = await realpath(baseDirectory).catch(() => resolve(baseDirectory));
  const candidate = resolve(resolvedBase, ...assetPath.split('/'));
  let realParent;
  try {
    realParent = await realpath(dirname(candidate));
  } catch {
    throw new ReviewReportError('report.asset-missing', `${assetPath} does not exist under the request directory`, {
      assetPath,
    });
  }
  const parentRelative = relative(resolvedBase, realParent);
  if (parentRelative !== '' && (parentRelative === '..' || parentRelative.startsWith(`..${sep}`) || isAbsolute(parentRelative))) {
    throw new ReviewReportError('report.asset-escape', `${assetPath} resolves outside the request directory`, {
      assetPath,
    });
  }
  const real = await realpath(candidate).catch(() => null);
  if (real === null) {
    throw new ReviewReportError('report.asset-missing', `${assetPath} does not exist under the request directory`, {
      assetPath,
    });
  }
  const targetRelative = relative(resolvedBase, real);
  if (targetRelative === '' || targetRelative === '..' || targetRelative.startsWith(`..${sep}`) || isAbsolute(targetRelative)) {
    throw new ReviewReportError('report.asset-escape', `${assetPath} resolves outside the request directory`, {
      assetPath,
    });
  }
  const info = await stat(real);
  if (!info.isFile()) {
    throw new ReviewReportError('report.asset-missing', `${assetPath} is not a regular file`, { assetPath });
  }
  return real;
}

// Streams the object, hashing while it reads, so a digest claim is checked
// against the real bytes rather than a cached index.
export async function readVerifiedImageFromFile(options) {
  const { baseDirectory, assetPath, mimeType, sha256, byteLength, label = assetPath } = options;
  const absolute = await resolveContainedFile(baseDirectory, assetPath);
  const hash = createHash('sha256');
  const chunks = [];
  for await (const chunk of createReadStream(absolute)) {
    hash.update(chunk);
    chunks.push(chunk);
  }
  return finishVerification({
    bytes: Buffer.concat(chunks),
    mimeType,
    sha256,
    byteLength,
    computed: `sha256:${hash.digest('hex')}`,
    assetPath,
    label,
  });
}

export async function readVerifiedImageFromStore(options) {
  const { store, reference, mimeType, sha256, label = 'stored image' } = options;
  if (store === null || typeof store !== 'object' || typeof store.readArtifact !== 'function') {
    throw new ReviewReportError('report.store', 'A ContentStore with readArtifact is required for a ContentStore frame');
  }
  const artifact = await store.readArtifact(reference, { verify: true });
  return finishVerification({
    bytes: artifact.bytes,
    mimeType,
    sha256: sha256 ?? reference.content,
    byteLength: reference.bytes,
    computed: artifact.content,
    assetPath: null,
    label,
  });
}

function dedupeDiagnostics(diagnostics) {
  const seen = new Set();
  return diagnostics.filter((entry) => {
    const key = `${entry.code}|${entry.field ?? ''}|${entry.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Refuses to emit metadata that would have to be scrubbed: a machine path or a
// credential in a manifest is a defect in the caller, not something to hide.
export function scanValueForLeaks(value, label) {
  const diagnostics = [];
  for (const entry of findMachinePaths(value)) {
    diagnostics.push(errorDiagnostic('report.machine-path', `${label} carries a machine absolute path at ${entry.field}`, {
      field: entry.field,
    }));
  }
  const redactions = [];
  sanitizeValue(value, '$', redactions);
  for (const redaction of redactions) {
    const code = redaction.redactionType === 'MachinePath' ? 'report.machine-path' : 'report.credential-field';
    const message =
      redaction.redactionType === 'MachinePath'
        ? `${label} carries a machine absolute path at ${redaction.field}`
        : `${label} carries a credential ${redaction.redactionType} at ${redaction.field}`;
    diagnostics.push(errorDiagnostic(code, message, { field: redaction.field }));
  }
  return dedupeDiagnostics(diagnostics);
}

// Base64 payloads are opaque; the skeleton is what must be path-free, and the
// embedded bytes are verified separately by digest.
export function stripEmbeddedPayloads(text) {
  return text.replace(/data:[^"')\s]+/gi, 'data:[embedded]');
}

const REMOTE_REFERENCE_RULES = Object.freeze([
  { code: 'report.remote-reference', pattern: /\bhttps?\s*:\s*\/\//i, label: 'an absolute web URL' },
  { code: 'report.remote-reference', pattern: /\b(?:ftp|ftps|ws|wss)\s*:\s*\/\//i, label: 'a remote scheme reference' },
  {
    code: 'report.remote-reference',
    pattern: /(?:^|[\s"'(=])\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/,
    label: 'a protocol-relative URL',
  },
  { code: 'report.remote-reference', pattern: /<link\b/i, label: 'a link element' },
  { code: 'report.remote-reference', pattern: /<script\b[^>]*\bsrc\s*=/i, label: 'a script element with src' },
  { code: 'report.remote-reference', pattern: /<iframe\b|<object\b|<embed\b/i, label: 'a foreign embedded document' },
  { code: 'report.remote-reference', pattern: /@import\b/i, label: 'a CSS import' },
  { code: 'report.remote-reference', pattern: /url\s*\(\s*['"]?\s*(?!data:)/i, label: 'a CSS url() reference' },
  { code: 'report.remote-reference', pattern: /<form\b/i, label: 'a form that could submit off the machine' },
  {
    code: 'report.network-call',
    pattern: /\b(?:XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts)\b/,
    label: 'a network API call',
  },
  { code: 'report.network-call', pattern: /\bfetch\s*\(/, label: 'a network fetch call' },
]);

export function scanDocumentForRemoteReferences(document, label) {
  const diagnostics = [];
  for (const rule of REMOTE_REFERENCE_RULES) {
    const match = rule.pattern.exec(document);
    if (match === null) continue;
    diagnostics.push(
      errorDiagnostic(rule.code, `${label} contains ${rule.label}; a comparison document stays offline`, {
        match: String(match[0]).slice(0, 40),
      }),
    );
  }
  return diagnostics;
}

export function scanHtmlForLeaks(html, label) {
  const skeleton = stripEmbeddedPayloads(html);
  return [...scanValueForLeaks(skeleton, label), ...scanDocumentForRemoteReferences(skeleton, label)];
}

export function parseHtmlAttributes(tagText) {
  const attributes = {};
  const pattern = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let match;
  while ((match = pattern.exec(tagText)) !== null) {
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    if (!Object.prototype.hasOwnProperty.call(attributes, name)) attributes[name] = value;
  }
  return attributes;
}

export function collectHtmlImageReferences(html) {
  const references = [];
  const pattern = /<img\b[^>]*>/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    const attributes = parseHtmlAttributes(match[0]);
    references.push({ tag: match[0], src: attributes.src ?? null, attributes });
  }
  return references;
}

const DATA_URI_BASE64 = /^data:([A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]*)$/;

export function decodeDataUri(source, label = 'data URI') {
  if (typeof source !== 'string') {
    throw new ReviewReportError('report.data-uri', `${label} is not a string`);
  }
  const match = DATA_URI_BASE64.exec(source);
  if (match === null) {
    throw new ReviewReportError('report.data-uri', `${label} is not a base64 data URI`);
  }
  const bytes = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (bytes.length === 0) {
    throw new ReviewReportError('report.data-uri', `${label} decodes to zero bytes`);
  }
  return { mimeType: match[1], bytes };
}

export async function listFilesUnder(directory, prefix = '') {
  const root = prefix === '' ? directory : join(directory, ...prefix.split('/'));
  const found = [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const childPrefix = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      found.push(...(await listFilesUnder(directory, childPrefix)));
    } else if (entry.isFile()) {
      found.push(childPrefix);
    }
  }
  found.sort();
  return found;
}
