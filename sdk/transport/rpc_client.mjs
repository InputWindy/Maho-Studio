// Host side of the studio.operator/1.0 standard stream binding.
//
// The client owns request ids and correlation. It is deliberately intolerant:
//
//   * the first frame must be a Session produced by a `hello` this client sent;
//   * a Session whose protocol, manifest or frame limit does not match the
//     negotiated values isolates the connection with -32001;
//   * a frame that cannot be decoded, a frame above the negotiated limit, a
//     frame that repeats a member and a response whose id is unknown all count as
//     protocol corruption: every pending request is rejected with
//     ProtocolCorrupted, the reason of the offending frame is kept, and the
//     connection is closed so a late answer can never be mistaken for a result.
//
// `progress` notifications are accepted at any time and never affect correctness.

import { JSONRPC_ERRORS, TransportError } from './errors.mjs';
import {
  DEFAULT_MAX_FRAME_BYTES,
  FrameDecoder,
  JSONRPC_VERSION,
  MIN_MAX_FRAME_BYTES,
  PROTOCOL_NAME,
  encodeFrame,
  encodeFrameBytes,
  isPlainObject,
} from './framing.mjs';
import {
  RPC_METHODS,
  assertControlAck,
  assertOutcome,
  assertProgress,
  assertProbe,
  assertReconciliation,
  assertRequestParams,
  assertSession,
} from './messages.mjs';
import { attachErrorListener, createWriter, waitForDrain } from './streams.mjs';

export function createRpcClient(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createRpcClient expects an options object');
  const readable = options.readable;
  const writable = options.writable;
  if (readable === null || typeof readable !== 'object') {
    throw new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'InternalError', 'The client needs a readable byte source');
  }
  const protocols = Array.isArray(options.protocols) && options.protocols.length > 0 ? [...options.protocols] : [PROTOCOL_NAME];
  const offeredFeatures = Array.isArray(options.features) ? [...options.features] : [];
  const requiredFeatures = Array.isArray(options.requiredFeatures) ? [...options.requiredFeatures] : [];
  const offeredMaxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const expectedManifest = options.expectedManifest ?? null;
  const requestTimeoutMs = options.requestTimeoutMs ?? 30000;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 15000;
  const idPrefix = typeof options.idPrefix === 'string' && options.idPrefix.length > 0 ? options.idPrefix : 'req';
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();

  const writer = createWriter(writable);
  const decoder = new FrameDecoder({
    maxFrameBytes: offeredMaxFrameBytes,
    onFrame: (message, envelope) => handleFrame(message, envelope),
    onError: (error) => failConnection(error),
  });

  const pending = new Map();
  const abandoned = new Set();
  const events = [];
  const errorCodes = [];
  const stats = {
    framesIn: 0,
    framesOut: 0,
    bytesIn: 0,
    bytesOut: 0,
    requests: 0,
    notifications: 0,
    responses: 0,
  };

  let session = null;
  let effectiveMaxFrameBytes = offeredMaxFrameBytes;
  let nextRequestId = 0;
  let closed = false;
  let corrupt = null;
  let executing = false;
  let readFinished = false;
  let resolveClosed;
  const closedPromise = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  function record(eventType, details = {}) {
    const entry = { at: clock().toISOString(), eventType, ...details };
    if (events.length < 4096) events.push(entry);
    if (onEvent) {
      try {
        onEvent(entry);
      } catch {
        // A listener must never break the protocol loop.
      }
    }
    return entry;
  }

  function rejectAll(error) {
    for (const [id, entry] of pending) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  function protocolFailure(error, details = {}) {
    const failure = new TransportError(error.code, 'ProtocolCorrupted', error.message, {
      fatal: true,
      details: { frameReasonType: error.reasonType, ...details },
    });
    return failure;
  }

  function failConnection(error) {
    if (corrupt !== null || closed) return;
    corrupt = protocolFailure(error);
    errorCodes.push(corrupt.code);
    record('ProtocolCorrupted', {
      protocolErrorCode: corrupt.code,
      protocolReasonType: error.reasonType,
      message: corrupt.message,
    });
    rejectAll(corrupt);
    closed = true;
    decoder.closed = true;
    try {
      if (typeof readable.destroy === 'function') readable.destroy();
      else if (typeof readable.cancel === 'function') Promise.resolve(readable.cancel()).catch(() => {});
    } catch {
      // The connection is already gone.
    }
    writer.end();
    resolveClosed({ statusType: 'Closed', reasonType: 'ProtocolCorrupted' });
  }

  function finishStream() {
    if (readFinished) return;
    readFinished = true;
    decoder.end();
    if (corrupt !== null) return;
    if (!closed) {
      const error = new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'ConnectionClosed', 'The plugin closed the connection before answering', {
        fatal: true,
      });
      record('ConnectionClosed', { pendingRequests: pending.size });
      rejectAll(error);
      closed = true;
      resolveClosed({ statusType: 'Closed', reasonType: 'ConnectionClosed' });
    }
  }

  async function readLoop() {
    try {
      if (typeof readable[Symbol.asyncIterator] === 'function') {
        for await (const chunk of readable) {
          stats.bytesIn += typeof chunk === 'string' ? chunk.length : chunk.byteLength ?? chunk.length ?? 0;
          decoder.feed(chunk);
          if (closed) break;
        }
      } else if (typeof readable.on === 'function') {
        await new Promise((resolveRead) => {
          readable.on('data', (chunk) => {
            stats.bytesIn += chunk.length;
            decoder.feed(chunk);
          });
          readable.on('end', resolveRead);
          readable.on('close', resolveRead);
          readable.on('error', resolveRead);
        });
      } else {
        throw new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'InternalError', 'The client needs an async iterable byte source');
      }
    } catch (error) {
      if (corrupt === null && !closed) failConnection(protocolFailure(new TransportError(JSONRPC_ERRORS.PARSE_ERROR, 'ParseError', String(error && error.message))));
    } finally {
      finishStream();
    }
  }

  function settleResponse(message) {
    stats.responses += 1;
    stats.framesIn += 1;
    const entry = pending.get(message.id);
    if (entry === undefined) {
      if (abandoned.has(message.id)) {
        abandoned.delete(message.id);
        record('LateResponseDropped', { requestId: message.id });
        return;
      }
      throw new TransportError(
        JSONRPC_ERRORS.INVALID_REQUEST,
        'UncorrelatedResponse',
        `The response id "${message.id}" does not belong to an outstanding request`,
      );
    }
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (Object.prototype.hasOwnProperty.call(message, 'error')) {
      const code = message.error.code;
      errorCodes.push(code);
      const declaredReason =
        message.error.data !== null && typeof message.error.data === 'object' && typeof message.error.data.reasonType === 'string'
          ? message.error.data.reasonType
          : null;
      const reasonType =
        code === JSONRPC_ERRORS.INCOMPATIBLE_PROTOCOL
          ? declaredReason === 'ManifestMismatch'
            ? 'ManifestMismatch'
            : 'HandshakeRejected'
          : code === JSONRPC_ERRORS.INTERNAL_ERROR
            ? 'InternalError'
            : 'InvalidRequest';
      record('ErrorResponse', { requestId: message.id, method: entry.method, code, message: message.error.message });
      entry.reject(
        new TransportError(code, reasonType, message.error.message, {
          fatal: false,
          requestId: message.id,
          details: message.error.data ?? null,
        }),
      );
      return;
    }
    if (entry.validate) {
      try {
        entry.validate(message.result);
      } catch (error) {
        entry.reject(error);
        throw error;
      }
    }
    entry.resolve(message.result);
  }

  function handleFrame(message, envelope) {
    stats.framesIn += 1;
    if (envelope.messageType === 'Response') {
      settleResponse(message);
      return;
    }
    if (envelope.messageType === 'Notification') {
      stats.notifications += 1;
      if (message.method === RPC_METHODS.progress) {
        let progress;
        try {
          progress = assertProgress(message.params);
        } catch (error) {
          record('InvalidProgress', { message: error.message });
          return;
        }
        record('Progress', { attemptId: progress.attemptId, completed: progress.completed });
        if (onProgress) {
          try {
            onProgress(progress);
          } catch {
            // Progress is advisory; a listener must not break the channel.
          }
        }
        return;
      }
      throw new TransportError(JSONRPC_ERRORS.METHOD_NOT_FOUND, 'MethodNotFound', `The plugin sent the unknown notification "${message.method}"`);
    }
    // The plugin must never send a request on this binding: it answers and it
    // notifies. Anything else is a protocol violation, not a new conversation.
    throw new TransportError(
      JSONRPC_ERRORS.INVALID_REQUEST,
      'InvalidRequest',
      `The plugin sent the unexpected request "${message.method}" to the host`,
    );
  }

  async function writeFrame(message) {
    if (closed) {
      throw new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'ConnectionClosed', 'The connection is closed');
    }
    const text = encodeFrame(message, effectiveMaxFrameBytes);
    stats.framesOut += 1;
    stats.bytesOut += new TextEncoder().encode(text).length;
    const result = writer.write(text);
    if (result === false) await waitForDrain(writable);
  }

  function send(method, params, config = {}) {
    return new Promise((resolve, reject) => {
      const id = `${idPrefix}-${++nextRequestId}`;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        abandoned.add(id);
        errorCodes.push(JSONRPC_ERRORS.INTERNAL_ERROR);
        record('RequestTimeout', { requestId: id, method, timeoutMs: config.timeoutMs ?? requestTimeoutMs });
        reject(
          new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'RequestTimeout', `"${method}" did not answer within ${config.timeoutMs ?? requestTimeoutMs} ms`, {
            fatal: false,
            requestId: id,
          }),
        );
      }, config.timeoutMs ?? requestTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      pending.set(id, { resolve, reject, timer, method, validate: config.validate ?? null });
      stats.requests += 1;
      writeFrame({ jsonrpc: JSONRPC_VERSION, id, method, params }).catch((error) => {
        if (!pending.has(id)) return;
        pending.delete(id);
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  // Isolate the connection from a client side contract failure.
  function abortConnection(error) {
    const failure = error instanceof TransportError ? error : protocolFailure(error);
    record('ProtocolCorrupted', {
      protocolErrorCode: failure.code,
      protocolReasonType: failure.reasonType,
      message: failure.message,
    });
    errorCodes.push(failure.code);
    corrupt = corrupt ?? failure;
    closed = true;
    decoder.closed = true;
    rejectAll(failure);
    try {
      if (typeof readable.destroy === 'function') readable.destroy();
    } catch {
      // Already gone.
    }
    writer.end();
    resolveClosed({ statusType: 'Closed', reasonType: failure.reasonType });
    return failure;
  }

  const client = {
    get session() {
      return session;
    },
    get closed() {
      return closed;
    },
    get corrupted() {
      return corrupt !== null;
    },
    get corruption() {
      return corrupt;
    },
    get maxFrameBytes() {
      return effectiveMaxFrameBytes;
    },
    get pendingCount() {
      return pending.size;
    },
    get events() {
      return events;
    },
    get errorCodes() {
      return errorCodes;
    },
    get stats() {
      return { ...stats };
    },
    get frameDecoder() {
      return decoder;
    },
    completion: closedPromise,

    async start() {
      if (session !== null) return session;
      void readLoop();
      const hello = {
        protocols,
        features: offeredFeatures,
        maxFrameBytes: offeredMaxFrameBytes,
      };
      let result;
      try {
        result = await send(RPC_METHODS.hello, hello, {
          timeoutMs: handshakeTimeoutMs,
          validate: (value) => assertSession(value),
        });
      } catch (error) {
        if (error instanceof TransportError && (error.reasonType === 'HandshakeRejected' || error.reasonType === 'ManifestMismatch')) {
          // A refused handshake is never a retryable request error: the peer and
          // this client do not share a protocol or a manifest, so the connection
          // is isolated.
          throw abortConnection(
            new TransportError(JSONRPC_ERRORS.INCOMPATIBLE_PROTOCOL, error.reasonType, error.message, {
              fatal: true,
              details: error.details,
            }),
          );
        }
        throw error;
      }
      if (!protocols.includes(result.protocol)) {
        throw abortConnection(
          new TransportError(JSONRPC_ERRORS.INCOMPATIBLE_PROTOCOL, 'IncompatibleProtocol', `The plugin chose "${result.protocol}", which was not offered`, {
            fatal: true,
          }),
        );
      }
      if (result.features.length > 0) {
        throw abortConnection(
          new TransportError(JSONRPC_ERRORS.INCOMPATIBLE_PROTOCOL, 'IncompatibleProtocol', 'The first version has no transport features', {
            fatal: true,
          }),
        );
      }
      for (const feature of requiredFeatures) {
        if (!result.features.includes(feature)) {
          throw abortConnection(
            new TransportError(JSONRPC_ERRORS.INCOMPATIBLE_PROTOCOL, 'IncompatibleProtocol', `The plugin did not confirm the required feature "${feature}"`, {
              fatal: true,
            }),
          );
        }
      }
      if (!Number.isSafeInteger(result.maxFrameBytes) || result.maxFrameBytes < MIN_MAX_FRAME_BYTES) {
        throw abortConnection(
          new TransportError(JSONRPC_ERRORS.INCOMPATIBLE_PROTOCOL, 'IncompatibleProtocol', 'The plugin offered an unusable maxFrameBytes', {
            fatal: true,
          }),
        );
      }
      if (result.maxFrameBytes > offeredMaxFrameBytes) {
        throw abortConnection(
          new TransportError(JSONRPC_ERRORS.INCOMPATIBLE_PROTOCOL, 'IncompatibleProtocol', 'The plugin raised maxFrameBytes above the host offer', {
            fatal: true,
          }),
        );
      }
      if (expectedManifest !== null && result.manifest !== expectedManifest) {
        throw abortConnection(
          new TransportError(JSONRPC_ERRORS.INCOMPATIBLE_PROTOCOL, 'ManifestMismatch', 'The plugin manifest digest does not match the bound provider manifest', {
            fatal: true,
          }),
        );
      }
      session = result;
      effectiveMaxFrameBytes = result.maxFrameBytes;
      decoder.maxFrameBytes = effectiveMaxFrameBytes;
      record('SessionEstablished', {
        protocol: result.protocol,
        maxFrameBytes: effectiveMaxFrameBytes,
        manifest: result.manifest,
      });
      return session;
    },

    abortWith: abortConnection,

    async probe(offerId, config = {}) {
      const params = assertRequestParams(RPC_METHODS.probe, { offerId });
      return send(RPC_METHODS.probe, params, { ...config, validate: (value) => assertProbe(value) });
    },

    async execute(request, config = {}) {
      if (executing) {
        throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'ExecuteInFlight', 'The binding allows one execute per connection', {
          fatal: false,
        });
      }
      const params = assertRequestParams(RPC_METHODS.execute, request);
      executing = true;
      try {
        return await send(RPC_METHODS.execute, params, { ...config, validate: (value) => assertOutcome(value) });
      } finally {
        executing = false;
      }
    },

    async suspend(attemptId, config = {}) {
      const params = assertRequestParams(RPC_METHODS.suspend, { attemptId });
      return send(RPC_METHODS.suspend, params, { ...config, validate: (value) => assertControlAck(value) });
    },

    async cancel(attemptId, config = {}) {
      const params = assertRequestParams(RPC_METHODS.cancel, { attemptId });
      return send(RPC_METHODS.cancel, params, { ...config, validate: (value) => assertControlAck(value) });
    },

    async reconcile(request, config = {}) {
      const params = assertRequestParams(RPC_METHODS.reconcile, request);
      return send(RPC_METHODS.reconcile, params, { ...config, validate: (value) => assertReconciliation(value) });
    },

    /** Close stdin so the plugin sees EOF, then stop reading. */
    close(reasonType = 'Closed') {
      if (closed) return;
      closed = true;
      decoder.closed = true;
      rejectAll(
        new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'ConnectionClosed', `The host closed the connection (${reasonType})`, {
          fatal: true,
        }),
      );
      try {
        writer.end();
      } catch {
        // Already gone.
      }
      try {
        if (typeof readable.destroy === 'function') readable.destroy();
      } catch {
        // Already gone.
      }
      record('Closed', { reasonType });
      resolveClosed({ statusType: 'Closed', reasonType });
    },

    frameFor(message) {
      return encodeFrameBytes(message, effectiveMaxFrameBytes);
    },
  };

  const onStreamError = (error) => {
    if (closed) return;
    record('StreamError', { message: String(error && error.message) });
  };
  attachErrorListener(readable, onStreamError);
  attachErrorListener(writable, onStreamError);

  return client;
}
