/**
 * Maho Studio - pre-production desk plugin: the project-side desk document file.
 *
 * WHAT THIS FILE IS
 *   The desk lives with the PROJECT, not with the repository: `.maho-studio/desk/desk.json` under the
 *   project directory. One file, one document, written as canonical JSON with a single trailing LF,
 *   so the same desk produces the same bytes on every machine and a diff is meaningful text rather
 *   than a whitespace argument.
 *
 * WHY CANONICAL JSON AND NOT PRETTY JSON
 *   Two people editing the same desk, two runs of the same derivation, and the content hash that
 *   tells "this desk changed" all need the file to be a function of the document alone. Canonical
 *   JSON (sorted keys, no insignificant whitespace, finite numbers only) gives exactly that: the
 *   byte length is the document's size, the hash of the file matches the hash of the document, and
 *   a re-write of an unchanged desk is a no-op on disk.
 *
 * WHY THE READER VALIDATES
 *   The file is the frozen truth the pipeline consumes without a human present, and it is also the
 *   one artifact a person may edit by hand or a merge tool may split. A reader that returned
 *   whatever happened to parse would let a torn merge reach the domain layer as a document that
 *   merely looks like a desk. `readDeskDocument` therefore returns either a document that already
 *   passed the validator or an error naming the file and the first defects - never something in
 *   between.
 *
 * WHY THE WRITER VALIDATES TOO
 *   Persisting a document its own reader would reject only moves the failure one save later, when
 *   the author is no longer looking. The writer refuses such a document up front, so every file this
 *   module produces is guaranteed readable by it.
 *
 * WHAT THIS MODULE MAY NOT DO
 *   It resolves exactly one path inside the project directory and refuses to leave it: the relative
 *   directory and file name are constants here, the resolved target is asserted to stay under the
 *   project root, and nothing outside `.maho-studio/desk` is ever read or written. It also refuses to
 *   persist a document carrying a machine-specific absolute path, because a desk is shared project
 *   truth and must not leak the author's machine into it.
 */

import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  assertNoMachinePath,
  canonicalJsonFile,
  isPlainObject,
  toSafeRelativePosixPath,
} from '../../src/core/canonical.mjs';

import { validateDeskDocument } from './desk_document.mjs';

/* ------------------------------------------------------------------------- */
/* Where the file lives                                                       */
/* ------------------------------------------------------------------------- */

/** Project-relative POSIX directory that holds the desk. */
export const DESK_RELATIVE_DIR = '.maho-studio/desk';

/** File name of the desk document inside `DESK_RELATIVE_DIR`. */
export const DESK_FILE_NAME = 'desk.json';

/** Project-relative POSIX path of the desk document, i.e. `.maho-studio/desk/desk.json`. */
export const DESK_RELATIVE_PATH = toSafeRelativePosixPath(
  `${DESK_RELATIVE_DIR}/${DESK_FILE_NAME}`,
);

/** A leading UTF-8 BOM is not part of a JSON document; a hand-edited file may still carry one. */
const BYTE_ORDER_MARK = '\uFEFF';

/** How many validator errors travel with a corrupt-document report. */
const REPORTED_ERROR_LIMIT = 8;

/* ------------------------------------------------------------------------- */
/* Error type                                                                 */
/* ------------------------------------------------------------------------- */

/**
 * Raised when the desk file cannot be read, parsed, validated or written.
 *
 * `code` is a stable machine-readable token; `details` carries the file's project-relative path and,
 * for a content defect, the first validator errors. Mirrors the house error shape.
 */
export class DeskStoreError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, details?: object, cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = 'DeskStoreError';
    this.code = options.code ?? 'DESK_STORE_ERROR';
    this.details = options.details ?? null;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      details: this.details,
    };
  }
}

/* ------------------------------------------------------------------------- */
/* Path resolution                                                            */
/* ------------------------------------------------------------------------- */

/**
 * Resolve the project directory, refusing anything that is not a usable string.
 *
 * The directory is a caller's choice, so it is validated here rather than trusted: an empty string
 * would silently resolve to the current working directory and write a desk into whatever project
 * happened to be there.
 */
function requireProjectDirectory(projectDirectory) {
  if (typeof projectDirectory !== 'string' || projectDirectory.trim().length === 0) {
    throw new DeskStoreError(
      `a project directory is required to locate the desk file, received ${
        typeof projectDirectory === 'string' ? 'an empty string' : typeof projectDirectory
      }`,
      {
        code: 'INVALID_PROJECT_DIRECTORY',
        details: {
          receivedType: typeof projectDirectory,
          receivedLength: typeof projectDirectory === 'string' ? projectDirectory.length : null,
        },
      },
    );
  }
  return path.resolve(projectDirectory);
}

/**
 * Absolute path of the desk document for a project.
 *
 * The path is always `<projectDirectory>/.maho-studio/desk/desk.json`. The containment check below
 * is not decoration: it is the one place that proves this module cannot be made to read or write
 * outside the project, whatever the caller passes.
 *
 * @param {string} projectDirectory project root (absolute, or relative to the current directory)
 * @returns {string} absolute path of the desk document
 * @throws {DeskStoreError} `INVALID_PROJECT_DIRECTORY` / `DESK_PATH_ESCAPE`
 */
export function deskFilePath(projectDirectory) {
  const root = requireProjectDirectory(projectDirectory);
  const segments = DESK_RELATIVE_DIR.split('/');
  const filePath = path.join(root, ...segments, DESK_FILE_NAME);
  const relative = path.relative(root, filePath);
  if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new DeskStoreError(
      `the desk path "${DESK_RELATIVE_PATH}" resolved outside the project directory`,
      {
        code: 'DESK_PATH_ESCAPE',
        details: { relativePath: DESK_RELATIVE_PATH, resolvedRelativePath: relative },
      },
    );
  }
  return filePath;
}

/* ------------------------------------------------------------------------- */
/* Reading                                                                    */
/* ------------------------------------------------------------------------- */

/**
 * Read the desk document of a project.
 *
 * Returns `null` when the project has no desk yet - a project that has never opened a lounge is a
 * normal, supported state, not an error. Anything else that is not a valid document throws: a file
 * that fails to parse and a file that fails the validator are the same class of problem (the desk on
 * disk is not the desk the pipeline can consume) and both report as `DESK_STORE_INVALID` with the
 * defects in `details.errors`.
 *
 * The read is synchronous by design: the document is validated before it is returned, so there is no
 * window in which a caller holds an unvalidated desk, and a caller cannot forget to await it.
 *
 * @param {string} projectDirectory project root
 * @returns {object | null} a desk document that already passed `validateDeskDocument`, or `null`
 * @throws {DeskStoreError} `INVALID_PROJECT_DIRECTORY` / `DESK_STORE_UNREADABLE` /
 *   `DESK_STORE_INVALID`
 */
export function readDeskDocument(projectDirectory) {
  const filePath = deskFilePath(projectDirectory);

  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return null;
    }
    throw new DeskStoreError(`could not read the desk file "${DESK_RELATIVE_PATH}"`, {
      code: 'DESK_STORE_UNREADABLE',
      details: { relativePath: DESK_RELATIVE_PATH, errorCode: error?.code ?? null },
      cause: error,
    });
  }

  const body = text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text;

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    throw new DeskStoreError(
      `the desk file "${DESK_RELATIVE_PATH}" is not valid JSON: ${error.message}`,
      {
        code: 'DESK_STORE_INVALID',
        details: {
          relativePath: DESK_RELATIVE_PATH,
          errors: [
            {
              path: DESK_RELATIVE_PATH,
              message: `the desk file is not valid JSON: ${error.message}`,
              code: 'UNPARSEABLE_DESK_JSON',
            },
          ],
          errorCount: 1,
        },
        cause: error,
      },
    );
  }

  const check = validateDeskDocument(parsed);
  if (!check.ok) {
    throw new DeskStoreError(
      `the desk file "${DESK_RELATIVE_PATH}" does not satisfy the desk document schema (${check.errors.length} violation(s), first: ${check.errors[0]?.path ?? '$'} ${check.errors[0]?.message ?? 'unknown'})`,
      {
        code: 'DESK_STORE_INVALID',
        details: {
          relativePath: DESK_RELATIVE_PATH,
          errors: check.errors.slice(0, REPORTED_ERROR_LIMIT),
          errorCount: check.errors.length,
        },
      },
    );
  }
  return parsed;
}

/* ------------------------------------------------------------------------- */
/* Writing                                                                    */
/* ------------------------------------------------------------------------- */

/**
 * Write the desk document of a project.
 *
 * The document is validated and then serialised as canonical JSON with one trailing LF, so the file
 * is a pure function of the desk: unchanged content re-writes identical bytes, and the returned
 * `byteLength` is both the file size and the size the derivation layers budget against.
 *
 * @param {string} projectDirectory project root
 * @param {object} desk desk document that passes `validateDeskDocument`
 * @returns {Promise<{ relativePath: string, byteLength: number }>}
 *   `relativePath` is project-relative POSIX (`.maho-studio/desk/desk.json`)
 * @throws {DeskStoreError} `INVALID_PROJECT_DIRECTORY` / `DESK_PATH_ESCAPE` /
 *   `INVALID_DESK_DOCUMENT` / `MACHINE_PATH_IN_DESK_DOCUMENT` / `DESK_STORE_UNWRITABLE`
 */
export async function writeDeskDocument(projectDirectory, desk) {
  const filePath = deskFilePath(projectDirectory);

  if (!isPlainObject(desk)) {
    throw new DeskStoreError(
      `the desk store can only persist a desk document object, received ${
        Array.isArray(desk) ? 'array' : typeof desk
      }`,
      {
        code: 'INVALID_DESK_DOCUMENT',
        details: {
          relativePath: DESK_RELATIVE_PATH,
          receivedType: Array.isArray(desk) ? 'array' : typeof desk,
        },
      },
    );
  }
  const check = validateDeskDocument(desk);
  if (!check.ok) {
    throw new DeskStoreError(
      `refusing to persist a desk document that its own reader would reject (${check.errors.length} violation(s), first: ${check.errors[0]?.path ?? '$'} ${check.errors[0]?.message ?? 'unknown'})`,
      {
        code: 'INVALID_DESK_DOCUMENT',
        details: {
          relativePath: DESK_RELATIVE_PATH,
          errors: check.errors.slice(0, REPORTED_ERROR_LIMIT),
          errorCount: check.errors.length,
        },
      },
    );
  }

  const serialized = canonicalJsonFile(desk);
  try {
    assertNoMachinePath(desk, `desk document ${DESK_RELATIVE_PATH}`);
  } catch (error) {
    throw new DeskStoreError(
      `refusing to persist a desk document that embeds a machine-specific absolute path`,
      {
        code: 'MACHINE_PATH_IN_DESK_DOCUMENT',
        details: {
          relativePath: DESK_RELATIVE_PATH,
          path: error?.details?.path ?? null,
          content: error?.details?.content ?? null,
        },
        cause: error,
      },
    );
  }

  try {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, serialized, 'utf8');
  } catch (error) {
    throw new DeskStoreError(`could not write the desk file "${DESK_RELATIVE_PATH}"`, {
      code: 'DESK_STORE_UNWRITABLE',
      details: { relativePath: DESK_RELATIVE_PATH, errorCode: error?.code ?? null },
      cause: error,
    });
  }

  return {
    relativePath: DESK_RELATIVE_PATH,
    byteLength: Buffer.byteLength(serialized, 'utf8'),
  };
}