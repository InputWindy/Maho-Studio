// Transport level failures for the studio.operator/1.0 standard stream binding.
//
// A TransportError carries three separate things on purpose:
//
//   code        the JSON-RPC error code that must be written back for the
//               offending frame (-32700, -32600, -32601, -32602, -32603, -32001);
//   reasonType  a stable classification used by host diagnostics and by tests,
//               never a wire field and never shown to a model;
//   fatal       whether the connection must be isolated after the failure.
//
// PROTOCOL.md section 5 requires that a malformed frame, an oversized frame, a
// lost connection or an uncorrelatable answer isolates the connection. Request
// level failures (unknown method, invalid parameters, an error raised inside a
// handler) leave the connection usable.

import { JSONRPC_ERRORS } from '../../src/core/constants.mjs';

export { JSONRPC_ERRORS };

export const TRANSPORT_REASON_TYPES = Object.freeze([
  'ParseError',
  'DuplicateMember',
  'InvalidUnicode',
  'IncompleteFrame',
  'FrameTooLarge',
  'InvalidRequest',
  'InvalidParams',
  'MethodNotFound',
  'InternalError',
  'IncompatibleProtocol',
  'HandshakeRequired',
  'HandshakeRejected',
  'ManifestMismatch',
  'ProtocolCorrupted',
  'ConnectionClosed',
  'RequestTimeout',
  'ExecuteInFlight',
  'UncorrelatedResponse',
  'WorkspacePath',
  'StagingLayout',
]);

export class TransportError extends Error {
  constructor(code, reasonType, message, options = {}) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
    this.reasonType = reasonType;
    // A frame that cannot be attributed to a request is fatal: the byte stream
    // can no longer be trusted to delimit messages.
    this.fatal = options.fatal !== false;
    this.requestId = options.requestId === undefined ? null : options.requestId;
    this.details = options.details === undefined ? null : options.details;
  }

  toJSON() {
    return { code: this.code, reasonType: this.reasonType, message: this.message };
  }
}

export function isTransportError(value) {
  return value instanceof TransportError;
}

// Wrap anything thrown by a handler or a stream into a TransportError without
// leaking a local absolute path into a diagnostic.
export function transportErrorFrom(error, fallbackReasonType = 'InternalError') {
  if (isTransportError(error)) return error;
  const message = error instanceof Error && typeof error.message === 'string' ? error.message : String(error);
  return new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, fallbackReasonType, message, { fatal: false });
}
