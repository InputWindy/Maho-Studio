/**
 * Strict, read-only parsing primitives for the training dataset verifier.
 *
 * This module owns four jobs and nothing else:
 *   1. decode bytes as BOM-free UTF-8 and parse JSON / JSONL with exact positions,
 *   2. validate forward-slash relative reference paths and their containment,
 *   3. hash payloads with a streaming SHA-256,
 *   4. enumerate directory trees without following symbolic links.
 *
 * It never writes to the filesystem. Every rejection is reported as a
 * structured diagnostic so a caller can decide whether the run blocks.
 */

import {
  createReadStream,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

/** Severity carried by every diagnostic. A run passes only without blocking entries. */
export const SEVERITY_TYPE = Object.freeze({
  BLOCKING: 'BlockingError',
  WARNING: 'Warning',
});

/** Digest form accepted everywhere a SHA-256 is declared. */
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

const UTF8_BOM_LENGTH = 3;
const MAX_ANCESTOR_WALK = 512;

/**
 * Append one structured diagnostic.
 *
 * @param {Array<object>|null} diagnostics collector, or null to drop the entry
 * @param {{code: string, message: string, severityType?: string, location?: object}} entry
 * @returns {object} the stored diagnostic
 */
export function addDiagnostic(diagnostics, entry) {
  const diagnostic = {
    code: entry.code,
    severityType: entry.severityType ?? SEVERITY_TYPE.BLOCKING,
    message: entry.message,
    location: entry.location && typeof entry.location === 'object' ? { ...entry.location } : {},
  };
  if (Array.isArray(diagnostics)) {
    diagnostics.push(diagnostic);
  }
  return diagnostic;
}

/** Count blocking diagnostics in a collector. */
export function countBlockingDiagnostics(diagnostics) {
  return diagnostics.filter((entry) => entry.severityType === SEVERITY_TYPE.BLOCKING).length;
}

// ---------------------------------------------------------------------------
// Byte decoding
// ---------------------------------------------------------------------------

/**
 * Decode a buffer as UTF-8 without a byte order mark.
 *
 * A byte order mark and invalid byte sequences are reported as blocking
 * diagnostics: the dataset contract is BOM-free UTF-8 text.
 *
 * @param {Buffer} buffer
 * @param {{diagnostics?: Array<object>|null, location?: object}} [options]
 * @returns {{ok: boolean, text: string, hadBom: boolean, decodeFailed: boolean}}
 */
export function decodeUtf8Strict(buffer, options = {}) {
  const { diagnostics = null, location = {} } = options;
  let payload = buffer;
  let hadBom = false;

  if (
    payload.length >= UTF8_BOM_LENGTH &&
    payload[0] === 0xef &&
    payload[1] === 0xbb &&
    payload[2] === 0xbf
  ) {
    hadBom = true;
    payload = payload.subarray(UTF8_BOM_LENGTH);
    addDiagnostic(diagnostics, {
      code: 'Utf8BomDetected',
      message: 'file begins with a UTF-8 byte order mark; the dataset contract requires BOM-free UTF-8',
      location,
    });
  }

  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    return { ok: true, text: decoder.decode(payload), hadBom, decodeFailed: false };
  } catch {
    addDiagnostic(diagnostics, {
      code: 'InvalidUtf8Encoding',
      message: 'file is not valid UTF-8; every dataset document must be BOM-free UTF-8 text',
      location,
    });
    return { ok: false, text: payload.toString('utf8'), hadBom, decodeFailed: true };
  }
}

// ---------------------------------------------------------------------------
// JSON parsing with exact positions and duplicate-key rejection
// ---------------------------------------------------------------------------

class JsonSyntaxProblem extends Error {
  constructor(message, line, column) {
    super(message);
    this.name = 'JsonSyntaxProblem';
    this.line = line;
    this.column = column;
  }
}

function createJsonReader(text) {
  return { text, index: 0, line: 1, column: 1 };
}

function peekCharacter(reader) {
  return reader.text[reader.index];
}

function advanceCharacter(reader) {
  const character = reader.text[reader.index];
  reader.index += 1;
  if (character === '\n') {
    reader.line += 1;
    reader.column = 1;
  } else {
    reader.column += 1;
  }
  return character;
}

function skipWhitespace(reader) {
  for (;;) {
    const character = reader.text[reader.index];
    if (character === ' ' || character === '\t' || character === '\n' || character === '\r') {
      advanceCharacter(reader);
    } else {
      return;
    }
  }
}

const JSON_NUMBER_PATTERN = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const JSON_UNICODE_ESCAPE_PATTERN = /^[0-9a-fA-F]{4}$/;

function readJsonString(reader) {
  const startLine = reader.line;
  const startColumn = reader.column;
  if (peekCharacter(reader) !== '"') {
    throw new JsonSyntaxProblem('expected a string literal', startLine, startColumn);
  }
  advanceCharacter(reader);
  let out = '';
  for (;;) {
    const character = peekCharacter(reader);
    if (character === undefined) {
      throw new JsonSyntaxProblem('unterminated string literal', startLine, startColumn);
    }
    if (character === '"') {
      advanceCharacter(reader);
      return out;
    }
    if (character === '\\') {
      const escapeLine = reader.line;
      const escapeColumn = reader.column;
      advanceCharacter(reader);
      const escape = peekCharacter(reader);
      if (escape === undefined) {
        throw new JsonSyntaxProblem('unterminated escape sequence', escapeLine, escapeColumn);
      }
      advanceCharacter(reader);
      switch (escape) {
        case '"':
          out += '"';
          break;
        case '\\':
          out += '\\';
          break;
        case '/':
          out += '/';
          break;
        case 'b':
          out += '\b';
          break;
        case 'f':
          out += '\f';
          break;
        case 'n':
          out += '\n';
          break;
        case 'r':
          out += '\r';
          break;
        case 't':
          out += '\t';
          break;
        case 'u': {
          const hex = reader.text.slice(reader.index, reader.index + 4);
          if (!JSON_UNICODE_ESCAPE_PATTERN.test(hex)) {
            throw new JsonSyntaxProblem('invalid \\u escape sequence', escapeLine, escapeColumn);
          }
          for (let step = 0; step < 4; step += 1) {
            advanceCharacter(reader);
          }
          out += String.fromCharCode(Number.parseInt(hex, 16));
          break;
        }
        default:
          throw new JsonSyntaxProblem(`unsupported escape sequence "\\${escape}"`, escapeLine, escapeColumn);
      }
      continue;
    }
    if (character.charCodeAt(0) < 0x20) {
      throw new JsonSyntaxProblem('unescaped control character inside a string literal', reader.line, reader.column);
    }
    out += advanceCharacter(reader);
  }
}

function readJsonNumber(reader) {
  const startLine = reader.line;
  const startColumn = reader.column;
  JSON_NUMBER_PATTERN.lastIndex = reader.index;
  const match = JSON_NUMBER_PATTERN.exec(reader.text);
  if (match === null) {
    throw new JsonSyntaxProblem('invalid number literal', startLine, startColumn);
  }
  const literal = match[0];
  for (let step = 0; step < literal.length; step += 1) {
    advanceCharacter(reader);
  }
  const value = Number(literal);
  if (!Number.isFinite(value)) {
    throw new JsonSyntaxProblem('number literal does not fit a finite double', startLine, startColumn);
  }
  return value;
}

function readJsonLiteral(reader, literal, value) {
  const startLine = reader.line;
  const startColumn = reader.column;
  if (reader.text.slice(reader.index, reader.index + literal.length) !== literal) {
    throw new JsonSyntaxProblem(`invalid literal; expected "${literal}"`, startLine, startColumn);
  }
  for (let step = 0; step < literal.length; step += 1) {
    advanceCharacter(reader);
  }
  return value;
}

function readJsonObject(reader, context) {
  const object = Object.create(null);
  advanceCharacter(reader);
  skipWhitespace(reader);
  if (peekCharacter(reader) === '}') {
    advanceCharacter(reader);
    return object;
  }
  const seenKeys = new Set();
  for (;;) {
    skipWhitespace(reader);
    const keyLine = reader.line;
    const keyColumn = reader.column;
    const key = readJsonString(reader);
    if (seenKeys.has(key)) {
      context.duplicateKeys.push({ key, line: keyLine, column: keyColumn });
    }
    seenKeys.add(key);
    skipWhitespace(reader);
    if (peekCharacter(reader) !== ':') {
      throw new JsonSyntaxProblem('expected ":" after an object key', reader.line, reader.column);
    }
    advanceCharacter(reader);
    object[key] = readJsonValue(reader, context);
    skipWhitespace(reader);
    const next = peekCharacter(reader);
    if (next === ',') {
      advanceCharacter(reader);
      continue;
    }
    if (next === '}') {
      advanceCharacter(reader);
      return object;
    }
    throw new JsonSyntaxProblem('expected "," or "}" inside an object', reader.line, reader.column);
  }
}

function readJsonArray(reader, context) {
  const array = [];
  advanceCharacter(reader);
  skipWhitespace(reader);
  if (peekCharacter(reader) === ']') {
    advanceCharacter(reader);
    return array;
  }
  for (;;) {
    array.push(readJsonValue(reader, context));
    skipWhitespace(reader);
    const next = peekCharacter(reader);
    if (next === ',') {
      advanceCharacter(reader);
      continue;
    }
    if (next === ']') {
      advanceCharacter(reader);
      return array;
    }
    throw new JsonSyntaxProblem('expected "," or "]" inside an array', reader.line, reader.column);
  }
}

function readJsonValue(reader, context) {
  skipWhitespace(reader);
  const character = peekCharacter(reader);
  if (character === undefined) {
    throw new JsonSyntaxProblem('unexpected end of document', reader.line, reader.column);
  }
  if (character === '{') {
    return readJsonObject(reader, context);
  }
  if (character === '[') {
    return readJsonArray(reader, context);
  }
  if (character === '"') {
    return readJsonString(reader);
  }
  if (character === 't') {
    return readJsonLiteral(reader, 'true', true);
  }
  if (character === 'f') {
    return readJsonLiteral(reader, 'false', false);
  }
  if (character === 'n') {
    return readJsonLiteral(reader, 'null', null);
  }
  if (character === '-' || (character >= '0' && character <= '9')) {
    return readJsonNumber(reader);
  }
  throw new JsonSyntaxProblem(`unexpected character "${character}"`, reader.line, reader.column);
}

function positionFor(location, line, column) {
  const hasLine = typeof location.line === 'number';
  const hasColumn = typeof location.column === 'number';
  return {
    ...location,
    line: hasLine ? location.line : line,
    column: hasColumn ? location.column : column,
  };
}

/**
 * Parse one JSON document with exact line/column reporting.
 *
 * Duplicate object keys are rejected: a document that declares the same key
 * twice has an ambiguous meaning and must not be trusted as evidence.
 *
 * @param {string} text
 * @param {{diagnostics?: Array<object>|null, location?: object}} [options]
 * @returns {{ok: boolean, value: unknown, duplicateKeys: Array<object>}}
 */
export function parseJsonText(text, options = {}) {
  const { diagnostics = null, location = {} } = options;
  const reader = createJsonReader(text);
  const context = { duplicateKeys: [] };
  let value;
  let failure = null;

  try {
    value = readJsonValue(reader, context);
    skipWhitespace(reader);
    if (reader.index !== text.length) {
      throw new JsonSyntaxProblem(
        'unexpected trailing content after the JSON document',
        reader.line,
        reader.column,
      );
    }
  } catch (error) {
    if (!(error instanceof JsonSyntaxProblem)) {
      throw error;
    }
    failure = error;
  }

  for (const duplicate of context.duplicateKeys) {
    addDiagnostic(diagnostics, {
      code: 'DuplicateJsonKey',
      message: `object key "${duplicate.key}" is declared more than once`,
      location: { ...positionFor(location, duplicate.line, duplicate.column), key: duplicate.key },
    });
  }

  if (failure !== null) {
    addDiagnostic(diagnostics, {
      code: 'InvalidJsonSyntax',
      message: failure.message,
      location: positionFor(location, failure.line, failure.column),
    });
    return { ok: false, value: undefined, duplicateKeys: context.duplicateKeys };
  }

  return { ok: context.duplicateKeys.length === 0, value, duplicateKeys: context.duplicateKeys };
}

// ---------------------------------------------------------------------------
// File readers
// ---------------------------------------------------------------------------

/**
 * Read a text file, reporting unreadable files and byte-level defects.
 *
 * @returns {{ok: boolean, missing: boolean, text: string, hadBom: boolean, decodeFailed: boolean}}
 */
export function readTextFile(absolutePath, options = {}) {
  const { diagnostics = null, location = {} } = options;
  let buffer;
  try {
    buffer = readFileSync(absolutePath);
  } catch (error) {
    const code = error && typeof error.code === 'string' ? error.code : 'EUNKNOWN';
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, missing: true, text: '', hadBom: false, decodeFailed: false };
    }
    addDiagnostic(diagnostics, {
      code: 'UnreadableDatasetFile',
      message: `file cannot be read (${code})`,
      location,
    });
    return { ok: false, missing: false, text: '', hadBom: false, decodeFailed: false };
  }
  const decoded = decodeUtf8Strict(buffer, { diagnostics, location });
  return {
    ok: decoded.ok,
    missing: false,
    text: decoded.text,
    hadBom: decoded.hadBom,
    decodeFailed: decoded.decodeFailed,
  };
}

/**
 * Read and parse one JSON file.
 *
 * @returns {{ok: boolean, missing: boolean, value: unknown}}
 */
export function readJsonFileStrict(absolutePath, options = {}) {
  const read = readTextFile(absolutePath, options);
  if (read.missing) {
    return { ok: false, missing: true, value: undefined };
  }
  if (read.decodeFailed) {
    return { ok: false, missing: false, value: undefined };
  }
  const parsed = parseJsonText(read.text, options);
  return { ok: parsed.ok, missing: false, value: parsed.value };
}

/**
 * Read and parse one JSONL file. Empty or damaged lines are rejected with the
 * exact one-based line number they occupy.
 *
 * @returns {{ok: boolean, missing: boolean, records: Array<{value: unknown, lineNumber: number}>,
 *   invalidLineNumbers: number[], blankLineNumbers: number[], lineCount: number}}
 */
export function readJsonlFileStrict(absolutePath, options = {}) {
  const { diagnostics = null, location = {} } = options;
  const read = readTextFile(absolutePath, options);
  const empty = { ok: false, missing: read.missing, records: [], invalidLineNumbers: [], blankLineNumbers: [], lineCount: 0 };
  if (read.missing || read.decodeFailed) {
    return empty;
  }

  const rawLines = read.text.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const records = [];
  const invalidLineNumbers = [];
  const blankLineNumbers = [];
  let ok = true;

  rawLines.forEach((rawLine, index) => {
    const lineNumber = index + 1;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const lineLocation = { ...location, line: lineNumber };

    if (line.trim() === '') {
      ok = false;
      blankLineNumbers.push(lineNumber);
      addDiagnostic(diagnostics, {
        code: 'EmptyJsonlLine',
        message: `line ${lineNumber} is empty; every JSONL line must carry exactly one JSON object`,
        location: lineLocation,
      });
      return;
    }

    const parsed = parseJsonText(line, { diagnostics, location: lineLocation });
    if (!parsed.ok) {
      ok = false;
      invalidLineNumbers.push(lineNumber);
      return;
    }
    records.push({ value: parsed.value, lineNumber });
  });

  return { ok, missing: false, records, invalidLineNumbers, blankLineNumbers, lineCount: rawLines.length };
}

// ---------------------------------------------------------------------------
// Relative reference path validation
// ---------------------------------------------------------------------------

const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

/**
 * Validate a forward-slash relative path.
 *
 * @param {unknown} candidate
 * @param {{allowTrailingSlash?: boolean}} [options]
 * @returns {{ok: boolean, reason?: string, detail?: string, segments?: string[]}}
 */
export function validateRelativePathSyntax(candidate, options = {}) {
  const { allowTrailingSlash = false } = options;

  if (typeof candidate !== 'string') {
    return { ok: false, reason: 'NotAString', detail: `received ${typeof candidate}` };
  }
  if (candidate.length === 0) {
    return { ok: false, reason: 'EmptyPath', detail: 'path is empty' };
  }
  if (candidate.includes('\u0000')) {
    return { ok: false, reason: 'NulByte', detail: 'path contains a NUL byte' };
  }
  if (CONTROL_CHARACTER_PATTERN.test(candidate)) {
    return { ok: false, reason: 'ControlCharacter', detail: 'path contains a control character' };
  }
  if (candidate.includes('\\')) {
    return {
      ok: false,
      reason: 'BackslashSeparator',
      detail: 'path must use "/" as its separator',
    };
  }
  if (candidate.startsWith('/')) {
    return { ok: false, reason: 'AbsolutePath', detail: 'path is absolute' };
  }
  if (WINDOWS_DRIVE_PATTERN.test(candidate)) {
    return { ok: false, reason: 'WindowsDrivePrefix', detail: 'path carries a Windows drive prefix' };
  }
  if (candidate.includes(':')) {
    return {
      ok: false,
      reason: 'ColonInPath',
      detail: 'path contains ":", which is reserved for drive letters and alternate data streams',
    };
  }

  const rawSegments = candidate.split('/');
  const segments = rawSegments.slice();
  if (allowTrailingSlash && segments.length > 1 && segments[segments.length - 1] === '') {
    segments.pop();
  }

  for (const segment of segments) {
    if (segment === '') {
      return { ok: false, reason: 'EmptySegment', detail: 'path contains an empty segment' };
    }
    if (segment === '.') {
      return { ok: false, reason: 'DotSegment', detail: 'path contains a "." segment' };
    }
    if (segment === '..') {
      return { ok: false, reason: 'ParentTraversal', detail: 'path escapes through a ".." segment' };
    }
  }

  return { ok: true, segments, reason: undefined, detail: undefined };
}

/**
 * Validate a path used to reference a material file.
 * Absolute paths, Windows drive prefixes, ".." traversal, empty segments,
 * NUL bytes and backslash separators are all rejected.
 *
 * @param {unknown} refPath
 * @returns {{ok: boolean, reason?: string, detail?: string}}
 */
export function validateRelativeReferencePath(refPath) {
  return validateRelativePathSyntax(refPath, { allowTrailingSlash: false });
}

// ---------------------------------------------------------------------------
// Containment
// ---------------------------------------------------------------------------

/**
 * Decide whether a resolved path still lives inside a resolved root.
 *
 * @param {string} rootRealPath an already resolved absolute path
 * @param {string} candidateRealPath an already resolved absolute path
 * @returns {boolean}
 */
export function isPathContainedWithin(rootRealPath, candidateRealPath) {
  const relative = path.relative(rootRealPath, candidateRealPath);
  if (relative === '') {
    return true;
  }
  if (path.isAbsolute(relative)) {
    return false;
  }
  return !relative.split(path.sep).includes('..');
}

function resolveNearestExistingAncestor(targetPath) {
  const trailingSegments = [];
  let current = targetPath;

  for (let step = 0; step < MAX_ANCESTOR_WALK; step += 1) {
    try {
      const resolvedAncestor = realpathSync.native(current);
      if (trailingSegments.length === 0) {
        return resolvedAncestor;
      }
      return path.join(resolvedAncestor, ...trailingSegments.slice().reverse());
    } catch (error) {
      const code = error && typeof error.code === 'string' ? error.code : 'EUNKNOWN';
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return null;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      trailingSegments.push(path.basename(current));
      current = parent;
    }
  }
  return null;
}

/**
 * Resolve a relative reference against a root and prove it cannot escape.
 *
 * Symbolic links are resolved before the containment test, so a link that
 * points outside the root is rejected even when the final file is missing.
 *
 * @param {string} rootRealPath root that has already been resolved
 * @param {unknown} relativePath forward-slash relative path
 * @param {{allowTrailingSlash?: boolean}} [options]
 * @returns {{ok: boolean, reason?: string, escapeType?: string, absolutePath?: string,
 *   realPath?: string, exists?: boolean}}
 */
export function resolveContainedPath(rootRealPath, relativePath, options = {}) {
  const syntax = validateRelativePathSyntax(relativePath, options);
  if (!syntax.ok) {
    return { ok: false, reason: syntax.reason, escapeType: 'Syntax', detail: syntax.detail };
  }

  const nativeRelative = syntax.segments.join(path.sep);
  const candidatePath = path.resolve(rootRealPath, nativeRelative);

  if (!isPathContainedWithin(rootRealPath, candidatePath)) {
    return { ok: false, reason: 'ParentTraversal', escapeType: 'Syntax' };
  }

  const resolvedCandidate = resolveNearestExistingAncestor(candidatePath);
  if (resolvedCandidate === null) {
    return { ok: false, reason: 'UnresolvablePath', escapeType: 'Resolution' };
  }
  if (!isPathContainedWithin(rootRealPath, resolvedCandidate)) {
    return { ok: false, reason: 'SymbolicLinkEscape', escapeType: 'SymbolicLink' };
  }

  return {
    ok: true,
    absolutePath: candidatePath,
    realPath: resolvedCandidate,
    exists: fileExists(candidatePath),
  };
}

function fileExists(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a directory to its real path, or null when it is absent. */
export function resolveRealDirectory(absolutePath) {
  try {
    const resolved = realpathSync.native(absolutePath);
    const stats = statSync(resolved);
    return stats.isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

/** Describe a path without throwing. Symbolic links are reported as such. */
export function describePath(absolutePath) {
  let linkStats;
  try {
    linkStats = lstatSync(absolutePath);
  } catch {
    return { exists: false, isFile: false, isDirectory: false, size: 0, isSymbolicLink: false };
  }
  const isSymbolicLink = linkStats.isSymbolicLink();
  if (!isSymbolicLink) {
    return {
      exists: true,
      isFile: linkStats.isFile(),
      isDirectory: linkStats.isDirectory(),
      size: linkStats.size,
      isSymbolicLink: false,
    };
  }
  try {
    const targetStats = statSync(absolutePath);
    return {
      exists: true,
      isFile: targetStats.isFile(),
      isDirectory: targetStats.isDirectory(),
      size: targetStats.size,
      isSymbolicLink: true,
    };
  } catch {
    return { exists: false, isFile: false, isDirectory: false, size: 0, isSymbolicLink: true };
  }
}

// ---------------------------------------------------------------------------
// Digests
// ---------------------------------------------------------------------------

/** Hash a buffer and return a lowercase hex digest. */
export function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** Hash a file with a streaming read and return a lowercase hex digest. */
export async function sha256File(absolutePath) {
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(absolutePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

/** Join lines into a stable digest over a manifest. */
export function sha256Lines(lines) {
  return sha256Buffer(Buffer.from(lines.join('\n'), 'utf8'));
}

// ---------------------------------------------------------------------------
// Directory enumeration
// ---------------------------------------------------------------------------

/**
 * Enumerate every file below a directory without following symbolic links.
 * Returned relative paths always use forward slashes.
 *
 * @param {string} rootDirectory
 * @returns {{ok: boolean, files: Array<{relativePath: string, absolutePath: string,
 *   isSymbolicLink: boolean, size: number, unsupportedType?: boolean}>,
 *   errorCode?: string, failedPath?: string}}
 */
export function walkFiles(rootDirectory) {
  const files = [];
  const pending = [{ absolutePath: rootDirectory, relativePath: '' }];

  while (pending.length > 0) {
    const current = pending.pop();
    let entries;
    try {
      entries = readdirSync(current.absolutePath, { withFileTypes: true });
    } catch (error) {
      return {
        ok: false,
        files,
        errorCode: error && typeof error.code === 'string' ? error.code : 'EUNKNOWN',
        failedPath: current.relativePath,
      };
    }

    for (const entry of entries) {
      const childAbsolute = path.join(current.absolutePath, entry.name);
      const childRelative =
        current.relativePath === '' ? entry.name : `${current.relativePath}/${entry.name}`;

      if (entry.isSymbolicLink()) {
        let size = 0;
        try {
          size = lstatSync(childAbsolute).size;
        } catch {
          size = -1;
        }
        files.push({ relativePath: childRelative, absolutePath: childAbsolute, isSymbolicLink: true, size });
        continue;
      }
      if (entry.isDirectory()) {
        pending.push({ absolutePath: childAbsolute, relativePath: childRelative });
        continue;
      }
      if (entry.isFile()) {
        let size = 0;
        try {
          size = statSync(childAbsolute).size;
        } catch {
          size = -1;
        }
        files.push({ relativePath: childRelative, absolutePath: childAbsolute, isSymbolicLink: false, size });
        continue;
      }
      files.push({
        relativePath: childRelative,
        absolutePath: childAbsolute,
        isSymbolicLink: false,
        size: -1,
        unsupportedType: true,
      });
    }
  }

  files.sort((left, right) => {
    if (left.relativePath < right.relativePath) return -1;
    if (left.relativePath > right.relativePath) return 1;
    return 0;
  });
  return { ok: true, files };
}

/** List immediate sub-directory names, sorted. Missing roots yield an empty list. */
export function listSubdirectoryNames(rootDirectory) {
  let entries;
  try {
    entries = readdirSync(rootDirectory, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort();
}
