// Plugin side of the studio.operator/1.0 standard stream binding.
//
// The adapter owns the handshake and the dispatch table so that a plugin only
// implements the Executor interface from protocol-v1.d.ts:
//
//     hello(request) -> Session
//     probe(offerId) -> Probe
//     execute(request) -> Outcome
//     suspend(request) -> ControlAck
//     cancel(request) -> ControlAck
//     reconcile?(request) -> Reconciliation
//
// Transport rules the adapter enforces, none of which a plugin may opt out of:
//
//   * the first frame must be `hello`; anything else is an invalid request and
//     the connection is closed;
//   * the Session selects the first server preferred protocol that the host also
//     offered, confirms an empty feature set, and never exceeds either side's
//     frame limit; with no common protocol the answer is -32001 and the
//     connection is closed;
//   * one execute may be in flight per connection, while suspend/cancel are
//     answered as they arrive;
//   * `progress` is written by the adapter as a notification, never as a reply.
//
// `serveExecutor(executor, streams, options)` is the whole plugin side: it starts
// serving and returns a handle whose `completion` settles when the connection
// ends.

import { JSONRPC_ERRORS, TransportError } from './errors.mjs';
import {
  DEFAULT_MAX_FRAME_BYTES,
  FrameDecoder,
  JSONRPC_VERSION,
  MIN_MAX_FRAME_BYTES,
  PROTOCOL_NAME,
  encodeFrame,
  encodeNotification,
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
import { attachErrorListener, chunkLength, createWriter, readChunks, waitForDrain } from './streams.mjs';

export function createRpcServer(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createRpcServer expects an options object');
  const executor = options.executor;
  if (executor === null || typeof executor !== 'object') {
    throw new TypeError('createRpcServer needs an executor object');
  }
  const serverProtocols = Array.isArray(options.protocols) && options.protocols.length > 0 ? [...options.protocols] : [PROTOCOL_NAME];
  const serverFeatures = Array.isArray(options.features) ? [...options.features] : [];
  const serverMaxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const declaredManifest = options.manifest ?? executor.manifest ?? null;
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;

  function connect(readable, writable) {
    const writer = createWriter(writable);
    const state = {
      session: null,
      closed: false,
      inFlight: null,
      errors: [],
      events: [],
      stats: { framesIn: 0, framesOut: 0, bytesIn: 0, bytesOut: 0, requests: 0, notifications: 0, responses: 0 },
      limit: serverMaxFrameBytes,
      completionResolve: null,
    };
    const completion = new Promise((resolve) => {
      state.completionResolve = resolve;
    });

    const decoder = new FrameDecoder({
      maxFrameBytes: serverMaxFrameBytes,
      onFrame: (message, envelope) => {
        state.stats.framesIn += 1;
        void dispatch(message, envelope).catch((error) => {
          state.errors.push({
            code: JSONRPC_ERRORS.INTERNAL_ERROR,
            reasonType: 'InternalError',
            message: error instanceof Error ? error.message : String(error),
          });
        });
      },
      onError: (error) => {
        state.errors.push({ code: error.code, reasonType: error.reasonType, message: error.message });
        record('ProtocolCorrupted', { protocolErrorCode: error.code, protocolReasonType: error.reasonType, message: error.message });
        // The frame cannot be attributed to a request, so the reply carries a null id.
        void sendError(null, error.code, error.message).finally(() => close('ProtocolCorrupted'));
      },
    });

    function record(eventType, details = {}) {
      const entry = { at: clock().toISOString(), eventType, ...details };
      if (state.events.length < 4096) state.events.push(entry);
      if (onEvent) {
        try {
          onEvent(entry);
        } catch {
          // A listener must never break the protocol loop.
        }
      }
    }

    async function writeFrame(text) {
      if (state.closed) return;
      state.stats.framesOut += 1;
      state.stats.bytesOut += chunkLength(text);
      const flushed = writer.write(text);
      if (flushed === false) await waitForDrain(writable);
    }

    function encode(message) {
      return encodeFrame(message, state.limit);
    }

    async function sendResult(id, result) {
      try {
        await writeFrame(encode({ jsonrpc: JSONRPC_VERSION, id, result }));
      } catch (error) {
        // A result the negotiated frame limit cannot carry is a plugin bug: the
        // large payload belongs in an artifact, not in an inline value.
        await sendError(
          id,
          JSONRPC_ERRORS.INTERNAL_ERROR,
          `The result cannot be framed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    async function sendError(id, code, message, data) {
      try {
        const error = { code, message };
        if (data !== undefined) error.data = data;
        await writeFrame(encode({ jsonrpc: JSONRPC_VERSION, id: id ?? null, error }));
      } catch {
        // The connection is already unusable.
      }
    }

    function close(reasonType) {
      if (state.closed) return;
      state.closed = true;
      decoder.closed = true;
      if (state.inFlight !== null) {
        try {
          state.inFlight.controller.abort(new Error(reasonType));
        } catch {
          // An abort listener must not break the close path.
        }
        state.inFlight = null;
      }
      try {
        writer.end();
      } catch {
        // Already gone.
      }
      record('Closed', { reasonType });
      state.completionResolve({ statusType: 'Closed', reasonType, errors: [...state.errors] });
    }

    async function dispatch(message, envelope) {
      if (state.closed) return;
      if (envelope.messageType === 'Response') {
        state.stats.responses += 1;
        state.errors.push({ code: JSONRPC_ERRORS.INVALID_REQUEST, reasonType: 'InvalidRequest', message: 'The host sent a response' });
        record('ProtocolCorrupted', { protocolReasonType: 'InvalidRequest', message: 'The host sent a response on this binding' });
        close('ProtocolCorrupted');
        return;
      }
      if (envelope.messageType === 'Notification') {
        state.stats.notifications += 1;
        await sendError(null, JSONRPC_ERRORS.INVALID_REQUEST, `The host does not send notifications on this binding ("${message.method}")`);
        close('ProtocolCorrupted');
        return;
      }
      state.stats.requests += 1;
      const id = message.id;
      if (state.session === null) {
        if (message.method !== RPC_METHODS.hello) {
          await sendError(id, JSONRPC_ERRORS.INVALID_REQUEST, 'The first frame must be "hello"');
          close('HandshakeRequired');
          return;
        }
        await handleHello(id, message.params);
        return;
      }
      try {
        const result = await invoke(message.method, message.params, id);
        if (result !== undefined) await sendResult(id, result);
      } catch (error) {
        const failure =
          error instanceof TransportError
            ? error
            : new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'InternalError', error instanceof Error ? error.message : String(error), {
                fatal: false,
              });
        state.errors.push({ code: failure.code, reasonType: failure.reasonType, message: failure.message, method: message.method });
        record('RequestFailed', { method: message.method, code: failure.code, reasonType: failure.reasonType });
        await sendError(id, failure.code, failure.message);
        if (failure.fatal) close(failure.reasonType);
      }
    }

    async function handleHello(id, params) {
      let request;
      try {
        request = assertRequestParams(RPC_METHODS.hello, params);
      } catch (error) {
        await sendError(id, error.code, error.message);
        close('HandshakeRejected');
        return;
      }
      const offered = new Set(request.protocols);
      const chosen = serverProtocols.find((entry) => offered.has(entry));
      if (chosen === undefined) {
        await sendError(
          id,
          JSONRPC_ERRORS.INCOMPATIBLE_PROTOCOL,
          `No common protocol: the host offered ${request.protocols.join(', ')} and the plugin supports ${serverProtocols.join(', ')}`,
          { reasonType: 'IncompatibleProtocol' },
        );
        close('IncompatibleProtocol');
        return;
      }
      if (request.features.length > 0) {
        await sendError(
          id,
          JSONRPC_ERRORS.INCOMPATIBLE_PROTOCOL,
          'The first version defines no transport features; features must be an empty array',
          { reasonType: 'IncompatibleProtocol' },
        );
        close('IncompatibleProtocol');
        return;
      }
      if (request.maxFrameBytes < MIN_MAX_FRAME_BYTES) {
        await sendError(id, JSONRPC_ERRORS.INVALID_PARAMS, `hello.maxFrameBytes must be at least ${MIN_MAX_FRAME_BYTES}`);
        close('IncompatibleProtocol');
        return;
      }

      let pluginSession;
      try {
        if (typeof executor.hello === 'function') {
          pluginSession = await executor.hello(request);
        } else {
          pluginSession = {
            protocol: chosen,
            features: [],
            maxFrameBytes: serverMaxFrameBytes,
            manifest: declaredManifest,
          };
        }
        if (!isPlainObject(pluginSession)) {
          throw new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'InternalError', 'The plugin hello handler did not return a Session object', {
            fatal: true,
          });
        }
      } catch (error) {
        const failure =
          error instanceof TransportError
            ? error
            : new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'InternalError', error instanceof Error ? error.message : String(error), {
                fatal: true,
              });
        await sendError(id, failure.code, failure.message);
        close(failure.reasonType);
        return;
      }
      if (pluginSession.protocol !== chosen) {
        await sendError(
          id,
          JSONRPC_ERRORS.INCOMPATIBLE_PROTOCOL,
          `The plugin answered the unnegotiated protocol "${String(pluginSession.protocol)}"`,
          { reasonType: 'IncompatibleProtocol' },
        );
        close('IncompatibleProtocol');
        return;
      }
      try {
        assertSession(pluginSession);
      } catch (error) {
        await sendError(id, error.code, error.message);
        close(error.reasonType);
        return;
      }
      if (pluginSession.features.length > 0) {
        await sendError(id, JSONRPC_ERRORS.INCOMPATIBLE_PROTOCOL, 'The first version defines no transport features', {
          reasonType: 'IncompatibleProtocol',
        });
        close('IncompatibleProtocol');
        return;
      }
      if (declaredManifest !== null && pluginSession.manifest !== declaredManifest) {
        await sendError(id, JSONRPC_ERRORS.INCOMPATIBLE_PROTOCOL, 'The plugin manifest digest does not match the served manifest', {
          reasonType: 'ManifestMismatch',
        });
        close('ManifestMismatch');
        return;
      }
      const limit = Math.min(request.maxFrameBytes, pluginSession.maxFrameBytes, serverMaxFrameBytes);
      if (!Number.isSafeInteger(limit) || limit < MIN_MAX_FRAME_BYTES) {
        await sendError(
          id,
          JSONRPC_ERRORS.INCOMPATIBLE_PROTOCOL,
          `The negotiated maxFrameBytes (${limit}) is below the usable minimum (${MIN_MAX_FRAME_BYTES})`,
        );
        close('IncompatibleProtocol');
        return;
      }
      const session = {
        protocol: chosen,
        features: [...serverFeatures],
        maxFrameBytes: limit,
        manifest: pluginSession.manifest,
      };
      state.session = session;
      state.limit = limit;
      decoder.maxFrameBytes = limit;
      record('SessionEstablished', { protocol: chosen, maxFrameBytes: limit, manifest: session.manifest });
      await sendResult(id, session);
    }

    async function invoke(method, params, id) {
      switch (method) {
        case RPC_METHODS.probe: {
          const request = assertRequestParams(method, params);
          if (typeof executor.probe !== 'function') {
            throw new TransportError(JSONRPC_ERRORS.METHOD_NOT_FOUND, 'MethodNotFound', 'The plugin does not implement probe', {
              fatal: false,
            });
          }
          return assertProbe(await executor.probe(request.offerId));
        }
        case RPC_METHODS.execute: {
          const request = assertRequestParams(method, params);
          if (state.inFlight !== null) {
            throw new TransportError(
              JSONRPC_ERRORS.INVALID_REQUEST,
              'ExecuteInFlight',
              'One execute may be in flight per connection; use a second worker process for parallel work',
              { fatal: false },
            );
          }
          if (typeof executor.execute !== 'function') {
            throw new TransportError(JSONRPC_ERRORS.METHOD_NOT_FOUND, 'MethodNotFound', 'The plugin does not implement execute', {
              fatal: false,
            });
          }
          const controller = new AbortController();
          state.inFlight = { attemptId: request.workspace.attemptId, controller, id };
          const helpers = {
            attemptId: request.workspace.attemptId,
            signal: controller.signal,
            progress: (entry) => notifyProgress(entry),
          };
          try {
            return assertOutcome(await executor.execute(request, helpers));
          } finally {
            if (state.inFlight !== null && state.inFlight.id === id) state.inFlight = null;
          }
        }
        case RPC_METHODS.suspend:
        case RPC_METHODS.cancel: {
          const request = assertRequestParams(method, params);
          const matched = state.inFlight !== null && state.inFlight.attemptId === request.attemptId;
          if (!matched) return { received: false };
          const handler = method === RPC_METHODS.suspend ? executor.suspend : executor.cancel;
          if (typeof handler !== 'function') return { received: false };
          const ack = assertControlAck(await handler(request));
          return { received: ack.received === true };
        }
        case RPC_METHODS.reconcile: {
          const request = assertRequestParams(method, params);
          if (typeof executor.reconcile !== 'function') {
            throw new TransportError(JSONRPC_ERRORS.METHOD_NOT_FOUND, 'MethodNotFound', 'The plugin does not implement reconcile', {
              fatal: false,
            });
          }
          return assertReconciliation(await executor.reconcile(request));
        }
        default:
          throw new TransportError(JSONRPC_ERRORS.METHOD_NOT_FOUND, 'MethodNotFound', `Unknown method "${method}"`, { fatal: false });
      }
    }

    function notifyProgress(progress) {
      let valid;
      try {
        valid = assertProgress(progress);
      } catch (error) {
        record('InvalidProgress', { message: error.message });
        return false;
      }
      if (state.session === null || state.closed) return false;
      state.stats.notifications += 1;
      void writeFrame(encodeNotification(RPC_METHODS.progress, valid, state.limit)).catch(() => {});
      return true;
    }

    async function readLoop() {
      try {
        for await (const chunk of readChunks(readable)) {
          state.stats.bytesIn += chunkLength(chunk);
          decoder.feed(chunk);
          if (state.closed) break;
        }
      } catch (error) {
        if (!state.closed) {
          state.errors.push({ code: JSONRPC_ERRORS.INTERNAL_ERROR, reasonType: 'ConnectionClosed', message: String(error && error.message) });
          close('ConnectionClosed');
        }
      } finally {
        decoder.end();
        if (!state.closed) close('ConnectionClosed');
      }
    }

    const onStreamError = (error) => {
      if (state.closed) return;
      record('StreamError', { message: String(error && error.message) });
    };
    attachErrorListener(readable, onStreamError);
    attachErrorListener(writable, onStreamError);

    const connection = {
      get session() {
        return state.session;
      },
      get closed() {
        return state.closed;
      },
      get errors() {
        return state.errors;
      },
      get events() {
        return state.events;
      },
      get stats() {
        return { ...state.stats };
      },
      completion,
      notifyProgress,
      sendNotification(method, params) {
        if (state.session === null || state.closed) return false;
        state.stats.notifications += 1;
        void writeFrame(encodeNotification(method, params, state.limit)).catch(() => {});
        return true;
      },
      close(reasonType = 'Closed') {
        close(reasonType);
      },
    };

    void readLoop();
    return connection;
  }

  return Object.freeze({ connect });
}

/**
 * Serve one Executor over a pair of byte streams.
 *
 * `streams` accepts `{ readable, writable }` and, as a convenience for process
 * entry points, `{ input, output }`.
 */
export function serveExecutor(executor, streams, options = {}) {
  if (!isPlainObject(streams)) throw new TypeError('serveExecutor expects { readable, writable } streams');
  const readable = streams.readable ?? streams.input;
  const writable = streams.writable ?? streams.output;
  if (readable === null || typeof readable !== 'object') throw new TypeError('serveExecutor needs a readable stream');
  if (writable === null || typeof writable !== 'object') throw new TypeError('serveExecutor needs a writable stream');
  const server = createRpcServer({ ...options, executor });
  return server.connect(readable, writable);
}
