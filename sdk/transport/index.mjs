// Plugin facing transport surface for studio.operator/1.0.
//
// This subpath is imported by a plugin process (or by its launcher) and by the
// host worker layer, and it is the only implementation of the local standard
// stream binding in this repository:
//
//   framing   NDJSON frames, UTF-8, LF terminated, JSON-RPC 2.0 envelopes, the
//             parse / invalid request / frame limit classification;
//   messages  the frozen method table and the structural validators for request
//             params, results and notifications;
//   paths     the workspace path policy: forward slashes, no parent segment, no
//             drive letter, no empty segment, no link escape, and the frozen
//             staging/sha256/<hex> layout;
//   client    the host side: hello negotiation, request correlation, progress.
//   server    the plugin side: hello negotiation and dispatch on an Executor,
//             wrapped by serveExecutor(executor, streams, options).
//
// Nothing here imports a host module, so a plugin can depend on this subpath
// without gaining access to the host control plane.

export {
  DEFAULT_MAX_FRAME_BYTES,
  FRAME_TERMINATOR,
  FrameDecoder,
  JSONRPC_VERSION,
  MAX_MAX_FRAME_BYTES,
  MAX_IDENTIFIER_LENGTH,
  MIN_MAX_FRAME_BYTES,
  PROTOCOL_NAME,
  assertFrameLimit,
  assertWellFormedValue,
  decodeFrameBytes,
  encodeError,
  encodeFrame,
  encodeFrameBytes,
  encodeNotification,
  encodeSuccess,
  isPlainObject,
  negotiateFrameLimit,
  validateEnvelope,
} from './framing.mjs';

export {
  JSONRPC_ERRORS,
  TRANSPORT_REASON_TYPES,
  TransportError,
  isTransportError,
  transportErrorFrom,
} from './errors.mjs';

export {
  EFFECT_TYPES,
  HOST_REQUEST_METHODS,
  OUTCOME_STATUS_TYPES,
  PLUGIN_NOTIFICATION_METHODS,
  RECONCILIATION_STATUS_TYPES,
  RPC_METHODS,
  SEVERITY_TYPES,
  STORAGE_TYPES,
  assertArtifactRef,
  assertControlAck,
  assertControlRequest,
  assertDiagnostic,
  assertExecuteRequest,
  assertOutcome,
  assertProbe,
  assertProgress,
  assertReconcileRequest,
  assertReconciliation,
  assertRef,
  assertRequestParams,
  assertSession,
  assertWorkspace,
  exactFields,
} from './messages.mjs';

export {
  DIGEST_PREFIX,
  MAX_RELATIVE_PATH_LENGTH,
  STAGING_CONTENT_DIRECTORY,
  STAGING_DIRECTORY,
  assertRelativePath,
  assertStagingLayout,
  checkRelativePath,
  contentForStagingPath,
  hexOfContent,
  isRelativePath,
  resolveWorkspacePath,
  stagingDirectoryOf,
  stagingPathForContent,
} from './paths.mjs';

export { createRpcClient } from './rpc_client.mjs';
export { createRpcServer, serveExecutor } from './rpc_server.mjs';
export { createWriter, isNodeWritable, isWebWritable, readChunks, waitForDrain } from './streams.mjs';
