// Atomic file primitives for the project host storage.
//
// Every durable write follows the same shape: write a uniquely named temporary
// file in the target directory, flush it (fsync), then publish it with either a
// hard link (never clobbers an existing name) or a rename (atomically replaces a
// pointer file). Readers therefore never observe a partially written record.

import { constants } from 'node:fs';
import { copyFile, link, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { storeFailure } from './errors.mjs';

// Hard links are the cheapest atomic no-clobber install, but a few filesystems
// do not implement them. Those codes fall back to an exclusive create/copy.
const LINK_UNAVAILABLE = new Set(['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS', 'EXDEV', 'EMLINK']);

let temporaryCounter = 0;

function temporaryPathFor(targetPath) {
  temporaryCounter += 1;
  const random = Math.random().toString(16).slice(2, 10);
  return `${targetPath}.tmp-${process.pid}-${temporaryCounter}-${random}`;
}

export async function writeFileSynced(path, bytes) {
  const handle = await open(path, 'wx');
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Install an already-synced temporary file under a final name without ever
// replacing an existing file. Returns "created" or "exists".
export async function installFileNoClobber(temporaryPath, targetPath) {
  await mkdir(dirname(targetPath), { recursive: true });
  try {
    await copyOrLink(temporaryPath, targetPath);
    return 'created';
  } catch (error) {
    if (error.code === 'EEXIST') return 'exists';
    throw error;
  }
}

async function copyOrLink(temporaryPath, targetPath) {
  try {
    await link(temporaryPath, targetPath);
    return;
  } catch (error) {
    if (!LINK_UNAVAILABLE.has(error.code)) throw error;
  }
  await copyFile(temporaryPath, targetPath, constants.COPYFILE_EXCL);
}

export async function writeAtomicNoClobber(targetPath, bytes) {
  await mkdir(dirname(targetPath), { recursive: true });
  const temporaryPath = temporaryPathFor(targetPath);
  await writeFileSynced(temporaryPath, bytes);
  try {
    return await installFileNoClobber(temporaryPath, targetPath);
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

export async function writeAtomicReplace(targetPath, bytes) {
  await mkdir(dirname(targetPath), { recursive: true });
  const temporaryPath = temporaryPathFor(targetPath);
  try {
    await writeFileSynced(temporaryPath, bytes);
    await rename(temporaryPath, targetPath);
    return 'replaced';
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

// Directory fsync makes a rename durable. Not every platform can open a
// directory as a file; that is a portability limit, not a correctness failure.
export async function syncDirectory(directory) {
  let handle;
  try {
    handle = await open(directory, 'r');
    await handle.sync();
  } catch {
    // Windows and some network filesystems reject directory handles.
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

export async function readTextFileIfPresent(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function readJsonFileIfPresent(path) {
  const text = await readTextFileIfPresent(path);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw storeFailure(
      'RecordCorrupt',
      'storage.record-json',
      `The stored record ${path} is not valid JSON: ${error.message}`,
    );
  }
}

// Journal records are stored as readable, stable JSON. Digests are always
// recomputed from the parsed value with RFC 8785, never from the file layout.
export function encodeRecord(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
}
