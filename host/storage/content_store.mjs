// Immutable content-addressed artifact storage (CAS) for the project host.
//
// Layout under the store root:
//   sha256/<hex>          artifact bytes, never rewritten
//   records/<hex>.json    { recordType, version, content, bytes, dependencies }
//   tmp/                  transient staging for atomic installs
//
// Guarantees:
//   * bytes are staged in a temporary file, hashed while they stream in, fsynced
//     and installed with a no-clobber link, so an existing object is never
//     replaced;
//   * the dependency set of an object is a sorted, duplicate-free digest set and
//     is frozen the first time the content is registered; a second registration
//     of the same content with a different set is refused;
//   * before sealing, the whole dependency closure is re-read from disk and
//     re-hashed, so a missing, truncated or substituted dependency aborts the
//     seal instead of producing an artifact that cannot be trusted;
//   * every read re-hashes the bytes on disk. The record file is a hint about
//     length and dependencies, never proof of integrity.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isSafeUInt, isValidDigest, isValidSet } from '../../src/core/validators.mjs';
import {
  encodeRecord,
  installFileNoClobber,
  readJsonFileIfPresent,
  writeAtomicNoClobber,
} from './atomic.mjs';
import { storeFailure } from './errors.mjs';

const RECORD_TYPE = 'ArtifactRecord';
const RECORD_VERSION = 1;
const DIGEST_PREFIX = 'sha256:';

function hexOf(content, path = 'content') {
  if (!isValidDigest(content)) {
    throw storeFailure(
      'ContentDigestInvalid',
      'content.digest-invalid',
      `${path} must be "sha256:" followed by 64 lowercase hex digits, received ${JSON.stringify(content)}`,
    );
  }
  return content.slice(DIGEST_PREFIX.length);
}

// A dependency set is a protocol set: ASCII ascending, no duplicates.
function normalizeDependencies(dependencies, path = 'dependencies') {
  if (dependencies === undefined) return [];
  if (!Array.isArray(dependencies)) {
    throw storeFailure('DependencySetInvalid', 'content.dependency-set', `${path} must be an array of digests`);
  }
  const seen = new Set();
  let previous = null;
  for (const [index, dependency] of dependencies.entries()) {
    if (!isValidDigest(dependency)) {
      throw storeFailure(
        'DependencySetInvalid',
        'content.dependency-set',
        `${path}[${index}] must be "sha256:" followed by 64 lowercase hex digits`,
      );
    }
    if (seen.has(dependency)) {
      throw storeFailure('DependencySetDuplicate', 'content.dependency-duplicate', `${path}[${index}] repeats ${dependency}`);
    }
    if (previous !== null && !(previous < dependency)) {
      throw storeFailure(
        'DependencySetOrder',
        'content.dependency-order',
        `${path} must be ASCII ascending without duplicates; ${dependency} follows ${previous}`,
      );
    }
    seen.add(dependency);
    previous = dependency;
  }
  return [...dependencies];
}

function normalizeArtifactRef(ref, path = 'artifact') {
  if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) {
    throw storeFailure('ArtifactRefInvalid', 'content.ref-invalid', `${path} must be an ArtifactRef object`);
  }
  const keys = Object.keys(ref).sort();
  if (keys.length !== 3 || keys[0] !== 'bytes' || keys[1] !== 'content' || keys[2] !== 'dependencies') {
    throw storeFailure(
      'ArtifactRefInvalid',
      'content.ref-invalid',
      `${path} must carry exactly content, bytes and dependencies`,
    );
  }
  hexOf(ref.content, `${path}.content`);
  if (!isSafeUInt(ref.bytes)) {
    throw storeFailure('ArtifactRefInvalid', 'content.ref-invalid', `${path}.bytes must be a non-negative safe integer`);
  }
  const dependencies = normalizeDependencies(ref.dependencies, `${path}.dependencies`);
  if (!isValidSet(dependencies)) {
    throw storeFailure('ArtifactRefInvalid', 'content.ref-invalid', `${path}.dependencies is not a canonical set`);
  }
  return { content: ref.content, bytes: ref.bytes, dependencies };
}

function sameDigests(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

async function hashIntoFile(temporaryPath, source) {
  await mkdir(dirname(temporaryPath), { recursive: true });
  const hash = createHash('sha256');
  let size = 0;
  const handle = await open(temporaryPath, 'wx');
  const consume = async (chunk) => {
    let buffer;
    if (typeof chunk === 'string') buffer = Buffer.from(chunk, 'utf8');
    else if (chunk instanceof Uint8Array) {
      buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    } else if (chunk instanceof ArrayBuffer) buffer = Buffer.from(chunk);
    else {
      throw storeFailure(
        'ContentInputType',
        'content.input',
        'sealArtifact accepts bytes, an ArrayBuffer, a Readable or an async iterable of byte chunks',
      );
    }
    hash.update(buffer);
    size += buffer.length;
    await handle.write(buffer);
  };
  try {
    if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
      await consume(source);
    } else if (source !== null && typeof source === 'object' && typeof source[Symbol.asyncIterator] === 'function') {
      for await (const chunk of source) {
        await consume(chunk);
      }
    } else {
      throw storeFailure(
        'ContentInputType',
        'content.input',
        'sealArtifact accepts bytes, an ArrayBuffer, a Readable or an async iterable of byte chunks',
      );
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  return { content: `${DIGEST_PREFIX}${hash.digest('hex')}`, bytes: size };
}

async function hashFile(path) {
  const hash = createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of createReadStream(path)) {
      hash.update(chunk);
      size += chunk.length;
    }
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw storeFailure('ArtifactMissing', 'content.artifact-missing', `The artifact bytes are missing on disk: ${path}`);
    }
    throw error;
  }
  return { content: `${DIGEST_PREFIX}${hash.digest('hex')}`, bytes: size };
}

class ContentStore {
  constructor(root) {
    this.root = root;
    this.closed = false;
  }

  artifactPath(content) {
    return join(this.root, 'sha256', hexOf(content));
  }

  recordPath(content) {
    return join(this.root, 'records', `${hexOf(content)}.json`);
  }

  assertOpen() {
    if (this.closed) throw storeFailure('StoreClosed', 'storage.closed', 'The content store has been closed');
  }

  async recordOf(content) {
    this.assertOpen();
    const expected = hexOf(content);
    const raw = await readJsonFileIfPresent(this.recordPath(content));
    if (raw === null) return null;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw storeFailure('RecordCorrupt', 'content.record', `The artifact record for ${content} must be an object`);
    }
    const keys = Object.keys(raw).sort();
    const expectedKeys = ['bytes', 'content', 'dependencies', 'recordType', 'version'];
    if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])) {
      throw storeFailure('RecordCorrupt', 'content.record', `The artifact record for ${content} has unexpected fields`);
    }
    if (raw.recordType !== RECORD_TYPE || raw.version !== RECORD_VERSION) {
      throw storeFailure('RecordCorrupt', 'content.record', `The artifact record for ${content} has an unknown version`);
    }
    if (raw.content !== content) {
      throw storeFailure(
        'RecordCorrupt',
        'content.record',
        `The artifact record ${expected}.json is filed under ${content}`,
      );
    }
    if (!isSafeUInt(raw.bytes)) {
      throw storeFailure('RecordCorrupt', 'content.record', `The artifact record for ${content} has an invalid length`);
    }
    return {
      recordType: RECORD_TYPE,
      version: RECORD_VERSION,
      content,
      bytes: raw.bytes,
      dependencies: normalizeDependencies(raw.dependencies, `record(${content}).dependencies`),
    };
  }

  async has(content) {
    hexOf(content);
    return (await this.recordOf(content)) !== null;
  }

  async sealArtifact(source, dependencies = [], options = {}) {
    this.assertOpen();
    const normalized = normalizeDependencies(dependencies);
    if (normalized.length > 0 && options.verifyDependencies !== false) {
      await this.collectClosure(normalized, 'dependencies');
    }

    const temporaryPath = join(
      this.root,
      'tmp',
      `seal-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`,
    );
    let sealed;
    try {
      sealed = await hashIntoFile(temporaryPath, source);
    } catch (error) {
      await unlink(temporaryPath).catch(() => {});
      throw error;
    }

    try {
      if (options.expectedContent !== undefined && options.expectedContent !== sealed.content) {
        throw storeFailure(
          'ContentDigestMismatch',
          'content.digest-mismatch',
          `The supplied bytes hash to ${sealed.content}, not the expected ${options.expectedContent}`,
        );
      }
      if (options.expectedBytes !== undefined && options.expectedBytes !== sealed.bytes) {
        throw storeFailure(
          'ContentLengthMismatch',
          'content.length-mismatch',
          `The supplied bytes are ${sealed.bytes} long, not the expected ${options.expectedBytes}`,
        );
      }

      const existing = await this.recordOf(sealed.content);
      if (existing !== null) {
        if (existing.bytes !== sealed.bytes) {
          throw storeFailure(
            'ArtifactBytesConflict',
            'content.bytes-conflict',
            `${sealed.content} is already registered with ${existing.bytes} bytes but the supplied bytes are ${sealed.bytes}`,
            { content: sealed.content },
          );
        }
        if (!sameDigests(existing.dependencies, normalized)) {
          throw storeFailure(
            'ArtifactDependencyConflict',
            'content.dependency-conflict',
            `${sealed.content} is already registered with a different dependency set; ` +
              `one digest cannot carry two conflicting dependency records`,
            { content: sealed.content, stored: existing.dependencies, supplied: normalized },
          );
        }
        await this.installBytes(temporaryPath, sealed);
        return { content: sealed.content, bytes: sealed.bytes, dependencies: normalized };
      }

      await this.installBytes(temporaryPath, sealed);
      const record = {
        recordType: RECORD_TYPE,
        version: RECORD_VERSION,
        content: sealed.content,
        bytes: sealed.bytes,
        dependencies: normalized,
      };
      const installed = await writeAtomicNoClobber(this.recordPath(sealed.content), encodeRecord(record));
      if (installed === 'exists') {
        const current = await this.recordOf(sealed.content);
        if (current === null || current.bytes !== sealed.bytes || !sameDigests(current.dependencies, normalized)) {
          throw storeFailure(
            'ArtifactDependencyConflict',
            'content.dependency-conflict',
            `${sealed.content} was registered concurrently with a conflicting record`,
            { content: sealed.content },
          );
        }
      }
      return { content: sealed.content, bytes: sealed.bytes, dependencies: normalized };
    } finally {
      await unlink(temporaryPath).catch(() => {});
    }
  }

  async installBytes(temporaryPath, sealed) {
    const target = this.artifactPath(sealed.content);
    const installed = await installFileNoClobber(temporaryPath, target);
    if (installed === 'exists') {
      const info = await stat(target);
      if (info.size !== sealed.bytes) {
        throw storeFailure(
          'ArtifactBytesConflict',
          'content.bytes-conflict',
          `${sealed.content} already exists on disk with ${info.size} bytes but ${sealed.bytes} were supplied; ` +
            'an existing object is never replaced',
          { content: sealed.content },
        );
      }
      // The name already promises this digest, but a damaged object must be
      // reported rather than silently reused for a new seal.
      const actual = await hashFile(target);
      if (actual.content !== sealed.content) {
        throw storeFailure(
          'ArtifactCorrupt',
          'content.artifact-corrupt',
          `${sealed.content} already exists on disk but its bytes hash to ${actual.content}; ` +
            'an existing object is reported, never replaced',
          { content: sealed.content, actual: actual.content },
        );
      }
    }
    return installed;
  }

  async readArtifact(ref, options = {}) {
    this.assertOpen();
    const verify = options.verify !== false;
    const normalized = normalizeArtifactRef(ref);
    const record = await this.recordOf(normalized.content);
    if (record === null) {
      throw storeFailure(
        'ArtifactMissing',
        'content.artifact-missing',
        `No artifact record exists for ${normalized.content}`,
        { content: normalized.content },
      );
    }
    if (record.bytes !== normalized.bytes || !sameDigests(record.dependencies, normalized.dependencies)) {
      throw storeFailure(
        'ArtifactRefMismatch',
        'content.ref-mismatch',
        `The supplied ArtifactRef for ${normalized.content} does not match the registered record`,
        { content: normalized.content },
      );
    }
    let bytes;
    try {
      const handle = await open(this.artifactPath(normalized.content), 'r');
      try {
        const info = await handle.stat();
        bytes = Buffer.alloc(info.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        bytes = bytes.subarray(0, offset);
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw storeFailure(
          'ArtifactMissing',
          'content.artifact-missing',
          `The artifact bytes for ${normalized.content} are missing on disk`,
          { content: normalized.content },
        );
      }
      throw error;
    }
    if (verify) {
      if (bytes.length !== record.bytes) {
        throw storeFailure(
          'ArtifactLengthMismatch',
          'content.length-mismatch',
          `The artifact ${normalized.content} is ${bytes.length} bytes on disk but ${record.bytes} bytes were registered`,
          { content: normalized.content },
        );
      }
      const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      if (digest !== record.content) {
        throw storeFailure(
          'ArtifactCorrupt',
          'content.artifact-corrupt',
          `The artifact ${normalized.content} hashes to ${digest} on disk; the bytes were truncated, replaced or corrupted`,
          { content: normalized.content, actual: digest },
        );
      }
    }
    return { content: normalized.content, bytes, record };
  }

  async verifyClosure(ref) {
    this.assertOpen();
    const normalized = normalizeArtifactRef(ref);
    const closure = await this.collectClosure([normalized.content], 'artifact');
    const root = closure.records.get(normalized.content);
    if (root.bytes !== normalized.bytes) {
      throw storeFailure(
        'ArtifactRefMismatch',
        'content.ref-mismatch',
        `The closure root ${normalized.content} is ${root.bytes} bytes but the reference claims ${normalized.bytes}`,
        { content: normalized.content },
      );
    }
    if (!sameDigests(root.dependencies, normalized.dependencies)) {
      throw storeFailure(
        'ArtifactRefMismatch',
        'content.ref-mismatch',
        `The closure root ${normalized.content} has a different dependency set than the reference`,
        { content: normalized.content },
      );
    }
    return {
      content: normalized.content,
      bytes: normalized.bytes,
      artifacts: closure.records.size,
      totalBytes: closure.totalBytes,
    };
  }

  // Iterative depth-first walk. A digest is only trusted after its bytes are
  // re-hashed from disk, so a substituted dependency is caught here.
  async collectClosure(roots, label = 'closure') {
    const normalizedRoots = roots.map((root) => {
      hexOf(root, `${label} root`);
      return root;
    });
    const records = new Map();
    const state = new Map();
    let totalBytes = 0;
    const stack = [];
    for (let index = normalizedRoots.length - 1; index >= 0; index -= 1) {
      stack.push({ content: normalizedRoots[index], phase: 0 });
    }
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const content = frame.content;
      if (frame.phase === 0) {
        const current = state.get(content);
        if (current === 1) {
          throw storeFailure(
            'DependencyCycle',
            'content.dependency-cycle',
            `The artifact dependency closure contains a cycle through ${content}`,
            { content },
          );
        }
        if (current === 2) {
          stack.pop();
          continue;
        }
        state.set(content, 1);
        const record = await this.recordOf(content);
        if (record === null) {
          throw storeFailure(
            'ArtifactMissing',
            'content.artifact-missing',
            `The dependency ${content} is not registered in this store`,
            { content },
          );
        }
        const actual = await hashFile(this.artifactPath(content));
        if (actual.bytes !== record.bytes) {
          throw storeFailure(
            'ArtifactLengthMismatch',
            'content.length-mismatch',
            `The artifact ${content} is ${actual.bytes} bytes on disk but ${record.bytes} bytes were registered`,
            { content },
          );
        }
        if (actual.content !== record.content) {
          throw storeFailure(
            'ArtifactCorrupt',
            'content.artifact-corrupt',
            `The artifact ${content} hashes to ${actual.content} on disk; the bytes were truncated, replaced or corrupted`,
            { content, actual: actual.content },
          );
        }
        records.set(content, record);
        totalBytes += actual.bytes;
        frame.phase = 1;
        frame.index = 0;
        for (let index = record.dependencies.length - 1; index >= 0; index -= 1) {
          const dependency = record.dependencies[index];
          if (state.get(dependency) === 1) {
            throw storeFailure(
              'DependencyCycle',
              'content.dependency-cycle',
              `The artifact dependency closure contains a cycle through ${dependency}`,
              { content: dependency },
            );
          }
          if (state.get(dependency) === undefined) {
            stack.push({ content: dependency, phase: 0 });
          }
        }
        continue;
      }
      state.set(content, 2);
      stack.pop();
    }
    return { records, totalBytes };
  }

  async close() {
    this.closed = true;
  }

  async artifacts() {
    this.assertOpen();
    const entries = await readdir(join(this.root, 'sha256'), { withFileTypes: true }).catch(() => []);
    const contents = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/^[0-9a-f]{64}$/.test(entry.name)) continue;
      const content = `${DIGEST_PREFIX}${entry.name}`;
      if ((await this.recordOf(content)) !== null) contents.push(content);
    }
    contents.sort();
    return contents;
  }
}

export async function createContentStore(options = {}) {
  const root = options.root;
  if (typeof root !== 'string' || root.length === 0) {
    throw storeFailure('StoreRoot', 'storage.root', 'createContentStore needs a non-empty root directory');
  }
  await mkdir(join(root, 'sha256'), { recursive: true });
  await mkdir(join(root, 'records'), { recursive: true });
  await mkdir(join(root, 'tmp'), { recursive: true });
  return new ContentStore(root);
}

export { normalizeArtifactRef, normalizeDependencies };
