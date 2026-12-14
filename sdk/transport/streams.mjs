// Minimal byte stream adaptation for the standard stream binding.
//
// The binding only needs "give me chunks" and "write these bytes". Node streams,
// web streams and async iterables are accepted so the same client and server run
// against a child process, against process.stdin/stdout and against an in-process
// pass-through pair in tests. Nothing here interprets framing.

import { JSONRPC_ERRORS, TransportError } from './errors.mjs';

export function isNodeWritable(writable) {
  return writable !== null && typeof writable === 'object' && typeof writable.write === 'function';
}

export function isWebWritable(writable) {
  return writable !== null && typeof writable === 'object' && typeof writable.getWriter === 'function';
}

export function createWriter(writable) {
  if (isNodeWritable(writable)) {
    return {
      write(text) {
        return writable.write(text);
      },
      end() {
        if (typeof writable.end === 'function') writable.end();
      },
    };
  }
  if (isWebWritable(writable)) {
    const encoder = new TextEncoder();
    const writer = writable.getWriter();
    return {
      write(text) {
        return writer.write(encoder.encode(text));
      },
      end() {
        Promise.resolve(writer.close()).catch(() => {});
      },
    };
  }
  throw new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'InternalError', 'The binding needs a writable byte sink');
}

export function attachErrorListener(stream, handler) {
  if (stream !== null && typeof stream === 'object' && typeof stream.on === 'function') {
    stream.on('error', handler);
  }
}

export async function waitForDrain(writable) {
  if (writable === null || typeof writable !== 'object' || typeof writable.once !== 'function') return;
  await new Promise((resolveDrain) => {
    const settle = () => {
      writable.removeListener('drain', settle);
      writable.removeListener('close', settle);
      writable.removeListener('error', settle);
      resolveDrain();
    };
    writable.once('drain', settle);
    writable.once('close', settle);
    writable.once('error', settle);
  });
}

export function chunkLength(chunk) {
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk).length;
  if (chunk !== null && typeof chunk === 'object') {
    if (typeof chunk.byteLength === 'number') return chunk.byteLength;
    if (typeof chunk.length === 'number') return chunk.length;
  }
  return 0;
}

/** Iterate a readable byte source as chunks. Ends on EOF or on a stream error. */
export async function* readChunks(readable) {
  if (readable === null || typeof readable !== 'object') {
    throw new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'InternalError', 'The binding needs a readable byte source');
  }
  if (typeof readable[Symbol.asyncIterator] === 'function') {
    yield* readable;
    return;
  }
  if (typeof readable.on === 'function') {
    const queue = [];
    let finished = false;
    let failure = null;
    let wake = null;
    const notify = () => {
      if (wake !== null) {
        const resume = wake;
        wake = null;
        resume();
      }
    };
    readable.on('data', (chunk) => {
      queue.push(chunk);
      notify();
    });
    readable.on('end', () => {
      finished = true;
      notify();
    });
    readable.on('close', () => {
      finished = true;
      notify();
    });
    readable.on('error', (error) => {
      failure = error;
      finished = true;
      notify();
    });
    for (;;) {
      while (queue.length > 0) yield queue.shift();
      if (failure !== null) throw failure;
      if (finished) return;
      await new Promise((resolveWake) => {
        wake = resolveWake;
      });
    }
  }
  throw new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'InternalError', 'The binding needs an async iterable byte source');
}
