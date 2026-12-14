// Local-only inference transport.
//
// C22 talks to exactly one local service, over exactly one loopback socket, with
// exactly one verified binding. Everything else is refused before a socket can
// exist:
//
//   1. endpoint  plain `http`, host in LOOPBACK_HOSTS, an explicit port that the
//                host authorised, and no credentials, query or fragment;
//   2. binding   a sealed local service binding whose digest matches and whose
//                host/port/service/model identity match this endpoint;
//   3. request   a host-supplied payload, a mandatory total timeout, an explicit
//                AbortSignal and a hard response byte ceiling;
//   4. response  a closed envelope: a non-empty candidate, version credentials
//                that match the binding, and structured usage in which a missing
//                measurement is `null` - never 0.
//
// This module never builds a prompt, never retries, never follows a redirect and
// never executes anything. The only side effect of a call is one POST to the
// authorised loopback endpoint. A remote host, a scheme other than plain http, a
// non-authorised port and an unverified binding are all refused locally, so no
// connection attempt is ever made for them.

import { request as httpRequest } from 'node:http';
import { canonicalDigest, canonicalize } from '../../src/core/canonical.mjs';
import { isSafeUInt, isValidDigest, isValidId, isValidUtcTime, isValidVersion } from '../../src/core/validators.mjs';
import {
  InferenceError,
  assertExactFields,
  assertKnownFields,
  assertPlainObject,
  assertPositiveUInt,
  assertString,
  deepFreeze,
  fail,
  isPlainObject,
  isoOf,
} from './support.mjs';

export const LOCAL_TRANSPORT_CODES = Object.freeze({
  argument: 'inference.argument',
  endpointInvalid: 'LocalEndpointInvalid',
  remoteEndpointForbidden: 'RemoteEndpointForbidden',
  portNotAuthorized: 'LocalPortNotAuthorized',
  bindingUnverified: 'ServiceBindingUnverified',
  versionMismatch: 'ServiceVersionMismatch',
  timeout: 'InferenceTimeout',
  aborted: 'InferenceAborted',
  responseTooLarge: 'InferenceResponseTooLarge',
  malformed: 'EmptyOrMalformedResponse',
  requestFailed: 'InferenceRequestFailed',
});

// The only three host forms a request may ever name. `localhost` is included
// because the protocol allows it; it is still a name that resolves on this
// machine, never a remote address.
export const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '[::1]']);

export const SERVICE_BINDING_SCHEMA = 'maho.local-service-binding/1';
export const SERVICE_BINDING_TYPES = Object.freeze(['LoopbackService']);
export const RESPONSE_RECEIPT_SCHEMA = 'maho.local-inference-response/1';

// Token accounting is a measurement, not a guess: a field the service did not
// report is `null` with `usageType: "Unknown"`, so a caller can never read a
// missing count as "zero tokens used".
export const USAGE_TYPES = Object.freeze(['Measured', 'Partial', 'Unknown']);

const BINDING_FIELDS = Object.freeze([
  'bindingSchema',
  'bindingId',
  'bindingType',
  'host',
  'port',
  'serviceVersion',
  'modelVersion',
  'modelDigest',
  'verifiedAt',
]);
const BINDING_SEALED_FIELDS = Object.freeze([...BINDING_FIELDS, 'bindingDigest']);
const ENVELOPE_FIELDS = Object.freeze(['candidate', 'serviceVersion', 'modelVersion', 'modelDigest', 'usage']);
const ENVELOPE_REQUIRED_FIELDS = Object.freeze(['candidate', 'serviceVersion', 'modelVersion', 'modelDigest']);
const USAGE_FIELDS = Object.freeze(['promptTokens', 'completionTokens', 'durationMs']);
const REQUEST_OPTION_FIELDS = Object.freeze(['timeoutMs', 'signal', 'maxResponseBytes']);

// ---------------------------------------------------------------------------
// Endpoint
// ---------------------------------------------------------------------------

function normalizeAllowedPorts(value) {
  if (!Array.isArray(value) || value.length === 0) {
    fail(LOCAL_TRANSPORT_CODES.argument, 'options.allowedPorts must be a non-empty array of authorised local ports');
  }
  const ports = new Set();
  for (const [index, port] of value.entries()) {
    if (!isSafeUInt(port) || port < 1 || port > 65535) {
      fail(LOCAL_TRANSPORT_CODES.argument, `options.allowedPorts[${index}] must be a TCP port between 1 and 65535`);
    }
    ports.add(port);
  }
  return ports;
}

function normalizeEndpointPath(value, path) {
  if (typeof value !== 'string' || value.length === 0) {
    fail(LOCAL_TRANSPORT_CODES.endpointInvalid, `${path} must be a non-empty request path`);
  }
  if (!value.startsWith('/')) fail(LOCAL_TRANSPORT_CODES.endpointInvalid, `${path} must start with "/"`);
  if (value.includes('\\')) fail(LOCAL_TRANSPORT_CODES.endpointInvalid, `${path} must use "/" separators`);
  if (value.includes('//')) fail(LOCAL_TRANSPORT_CODES.endpointInvalid, `${path} may not contain an empty segment`);
  if (value.includes('?') || value.includes('#')) {
    fail(LOCAL_TRANSPORT_CODES.endpointInvalid, `${path} may not carry a query or fragment`);
  }
  for (const segment of value.split('/')) {
    if (segment === '.' || segment === '..') {
      fail(LOCAL_TRANSPORT_CODES.endpointInvalid, `${path} may not contain "." or ".." segments`);
    }
    for (let index = 0; index < segment.length; index += 1) {
      if (segment.charCodeAt(index) < 0x20) {
        fail(LOCAL_TRANSPORT_CODES.endpointInvalid, `${path} may not contain control characters`);
      }
    }
  }
  return value;
}

function normalizeEndpoint(raw, allowedPorts) {
  if (typeof raw === 'string') {
    let url;
    try {
      url = new URL(raw);
    } catch (error) {
      fail(LOCAL_TRANSPORT_CODES.endpointInvalid, `options.endpoint is not a URL: ${error.message}`);
    }
    if (url.protocol !== 'http:') {
      fail(
        LOCAL_TRANSPORT_CODES.remoteEndpointForbidden,
        `options.endpoint uses "${url.protocol}"; only plain http to a loopback address is allowed`,
        { reasonType: 'SchemeForbidden', scheme: url.protocol },
      );
    }
    if (url.username !== '' || url.password !== '') {
      fail(LOCAL_TRANSPORT_CODES.endpointInvalid, 'options.endpoint may not embed credentials; the binding is the credential');
    }
    if (url.search !== '' || url.hash !== '') {
      fail(LOCAL_TRANSPORT_CODES.endpointInvalid, 'options.endpoint may not carry a query or fragment');
    }
    const host = url.hostname.toLowerCase();
    assertLoopbackHost(host);
    if (url.port === '') {
      fail(LOCAL_TRANSPORT_CODES.endpointInvalid, 'options.endpoint must name an explicit port; a default port is never assumed');
    }
    return finishEndpoint(host, Number(url.port), url.pathname, allowedPorts);
  }

  assertExactFields(raw, ['host', 'port'], ['path'], 'options.endpoint');
  const host = assertString(raw.host, 'options.endpoint.host', { nonEmpty: true }).toLowerCase();
  assertLoopbackHost(host);
  if (!isSafeUInt(raw.port)) {
    fail(LOCAL_TRANSPORT_CODES.endpointInvalid, 'options.endpoint.port must be an explicit integer port');
  }
  const path = raw.path === undefined ? '/' : raw.path;
  return finishEndpoint(host, raw.port, path, allowedPorts);
}

function assertLoopbackHost(host) {
  if (!LOOPBACK_HOSTS.includes(host)) {
    fail(
      LOCAL_TRANSPORT_CODES.remoteEndpointForbidden,
      `options.endpoint names "${host}", which is not a loopback address; a remote inference endpoint is never contacted`,
      { reasonType: 'HostNotLoopback', host },
    );
  }
}

function finishEndpoint(host, port, rawPath, allowedPorts) {
  if (!isSafeUInt(port) || port < 1 || port > 65535) {
    fail(LOCAL_TRANSPORT_CODES.endpointInvalid, 'options.endpoint.port must be a TCP port between 1 and 65535');
  }
  if (!allowedPorts.has(port)) {
    fail(
      LOCAL_TRANSPORT_CODES.portNotAuthorized,
      `port ${port} is not in the host-authorised local port list; an unlisted loopback port is refused`,
      { reasonType: 'PortNotAuthorized', port, allowedPorts: [...allowedPorts].sort((left, right) => left - right) },
    );
  }
  const path = normalizeEndpointPath(rawPath, 'options.endpoint.path');
  return deepFreeze({ host, port, path });
}

// ---------------------------------------------------------------------------
// Verified local service binding
// ---------------------------------------------------------------------------

// The seal is computed over exactly the nine verified fields, never over the
// sealed record, so `bindingDigest` can never depend on itself.
function bindingSeal(record) {
  const payload = {};
  for (const field of BINDING_FIELDS) payload[field] = record[field];
  return canonicalDigest(payload);
}

// Seal a host-verified local service binding. The host supplies the nine facts
// it verified; the digest makes any later edit detectable.
export function createServiceBinding(input) {
  assertExactFields(input, BINDING_FIELDS, [], '$serviceBinding');
  const record = {
    bindingSchema: assertString(input.bindingSchema, '$serviceBinding.bindingSchema', { nonEmpty: true }),
    bindingId: assertString(input.bindingId, '$serviceBinding.bindingId', { nonEmpty: true }),
    bindingType: input.bindingType,
    host: assertString(input.host, '$serviceBinding.host', { nonEmpty: true }).toLowerCase(),
    port: input.port,
    serviceVersion: input.serviceVersion,
    modelVersion: input.modelVersion,
    modelDigest: input.modelDigest,
    verifiedAt: input.verifiedAt,
  };
  if (record.bindingSchema !== SERVICE_BINDING_SCHEMA) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, `$serviceBinding.bindingSchema must be ${SERVICE_BINDING_SCHEMA}`);
  }
  if (!SERVICE_BINDING_TYPES.includes(record.bindingType)) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, `$serviceBinding.bindingType must be one of ${SERVICE_BINDING_TYPES.join(', ')}`);
  }
  if (!isValidId(record.bindingId)) fail(LOCAL_TRANSPORT_CODES.bindingUnverified, '$serviceBinding.bindingId must be an ASCII identifier');
  assertLoopbackHost(record.host);
  if (!isSafeUInt(record.port) || record.port < 1 || record.port > 65535) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, '$serviceBinding.port must be a TCP port between 1 and 65535');
  }
  if (!isValidVersion(record.serviceVersion)) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, '$serviceBinding.serviceVersion must be a version without leading zeros');
  }
  if (typeof record.modelVersion !== 'string' || record.modelVersion.length === 0) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, '$serviceBinding.modelVersion must be a non-empty string');
  }
  if (!isValidDigest(record.modelDigest)) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, '$serviceBinding.modelDigest must be a sha256 digest of the local model');
  }
  if (!isValidUtcTime(record.verifiedAt)) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, '$serviceBinding.verifiedAt must be a UTC timestamp with milliseconds');
  }
  const sealed = { ...record, bindingDigest: bindingSeal(record) };
  return deepFreeze(sealed);
}

function verifyServiceBinding(binding, endpoint) {
  assertExactFields(binding, BINDING_SEALED_FIELDS, [], 'options.serviceBinding');
  if (binding.bindingSchema !== SERVICE_BINDING_SCHEMA) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, `options.serviceBinding.bindingSchema must be ${SERVICE_BINDING_SCHEMA}`);
  }
  if (!SERVICE_BINDING_TYPES.includes(binding.bindingType)) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, 'options.serviceBinding.bindingType must name a loopback service');
  }
  if (!isValidId(binding.bindingId)) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, 'options.serviceBinding.bindingId must be an ASCII identifier');
  }
  if (!isValidDigest(binding.bindingDigest)) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, 'options.serviceBinding.bindingDigest must be a sha256 digest');
  }
  const recomputed = bindingSeal(binding);
  if (recomputed !== binding.bindingDigest) {
    fail(
      LOCAL_TRANSPORT_CODES.bindingUnverified,
      'options.serviceBinding does not match its own digest; the binding was edited after the host verified it',
      { reasonType: 'BindingDigestMismatch', expected: binding.bindingDigest, recomputed },
    );
  }
  if (!isValidUtcTime(binding.verifiedAt)) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, 'options.serviceBinding.verifiedAt must be a UTC timestamp with milliseconds');
  }
  if (binding.host !== endpoint.host || binding.port !== endpoint.port) {
    fail(
      LOCAL_TRANSPORT_CODES.bindingUnverified,
      'options.serviceBinding was verified for a different endpoint than options.endpoint names',
      { reasonType: 'EndpointMismatch', binding: { host: binding.host, port: binding.port }, endpoint },
    );
  }
  if (!isValidVersion(binding.serviceVersion)) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, 'options.serviceBinding.serviceVersion must be a version without leading zeros');
  }
  if (typeof binding.modelVersion !== 'string' || binding.modelVersion.length === 0) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, 'options.serviceBinding.modelVersion must be a non-empty string');
  }
  if (!isValidDigest(binding.modelDigest)) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, 'options.serviceBinding.modelDigest must be a sha256 digest');
  }
  return deepFreeze({
    bindingId: binding.bindingId,
    bindingDigest: binding.bindingDigest,
    serviceVersion: binding.serviceVersion,
    modelVersion: binding.modelVersion,
    modelDigest: binding.modelDigest,
    verifiedAt: binding.verifiedAt,
  });
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

function readMeasurement(value, path) {
  if (value === undefined) return null;
  if (!isSafeUInt(value)) {
    fail(LOCAL_TRANSPORT_CODES.malformed, `${path} must be a non-negative safe integer when present`, {
      reasonType: 'UsageInvalid',
      field: path,
    });
  }
  return value;
}

function buildUsage(rawUsage, durationMs) {
  if (rawUsage !== undefined && !isPlainObject(rawUsage)) {
    fail(LOCAL_TRANSPORT_CODES.malformed, 'the response "usage" field must be an object when present', {
      reasonType: 'UsageInvalid',
    });
  }
  const source = rawUsage ?? {};
  for (const key of Object.keys(source)) {
    if (!USAGE_FIELDS.includes(key)) {
      fail(LOCAL_TRANSPORT_CODES.malformed, `the response "usage" field carries unknown field "${key}"`, {
        reasonType: 'UsageInvalid',
        field: key,
      });
    }
  }
  const promptTokens = readMeasurement(source.promptTokens, 'usage.promptTokens');
  const completionTokens = readMeasurement(source.completionTokens, 'usage.completionTokens');
  const serviceDurationMs = readMeasurement(source.durationMs, 'usage.durationMs');
  const missingFields = [];
  if (promptTokens === null) missingFields.push('promptTokens');
  if (completionTokens === null) missingFields.push('completionTokens');
  if (serviceDurationMs === null) missingFields.push('durationMs');
  const measured = 3 - missingFields.length;
  const usageType = measured === 3 ? 'Measured' : measured === 0 ? 'Unknown' : 'Partial';
  const totalTokens =
    promptTokens === null || completionTokens === null ? null : promptTokens + completionTokens;
  return {
    usageType,
    promptTokens,
    completionTokens,
    totalTokens,
    durationMs,
    serviceDurationMs,
    missingFields: missingFields.sort(),
  };
}

// ---------------------------------------------------------------------------
// Response envelope
// ---------------------------------------------------------------------------

function interpretResponse(text, settings) {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    fail(LOCAL_TRANSPORT_CODES.malformed, 'the local service returned an empty body', { reasonType: 'EmptyBody' });
  }
  let envelope;
  try {
    envelope = JSON.parse(trimmed);
  } catch (error) {
    fail(LOCAL_TRANSPORT_CODES.malformed, `the local service answered with non-JSON text: ${error.message}`, {
      reasonType: 'NotJson',
    });
  }
  if (!isPlainObject(envelope)) {
    fail(LOCAL_TRANSPORT_CODES.malformed, 'the local service answered with a non-object envelope', {
      reasonType: 'EnvelopeNotObject',
    });
  }
  for (const key of Object.keys(envelope)) {
    if (!ENVELOPE_FIELDS.includes(key)) {
      fail(LOCAL_TRANSPORT_CODES.malformed, `the response envelope carries unknown field "${key}"`, {
        reasonType: 'UnknownField',
        field: key,
      });
    }
  }
  for (const field of ENVELOPE_REQUIRED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(envelope, field)) {
      fail(LOCAL_TRANSPORT_CODES.malformed, `the response envelope is missing "${field}"`, {
        reasonType: 'MissingField',
        field,
      });
    }
  }

  const binding = settings.versionReceipt;
  if (typeof envelope.serviceVersion !== 'string' || envelope.serviceVersion !== binding.serviceVersion) {
    fail(LOCAL_TRANSPORT_CODES.versionMismatch, 'the answering service reports a different version than the verified binding', {
      reasonType: 'ServiceVersion',
      expected: binding.serviceVersion,
      actual: typeof envelope.serviceVersion === 'string' ? envelope.serviceVersion : null,
    });
  }
  if (typeof envelope.modelVersion !== 'string' || envelope.modelVersion !== binding.modelVersion) {
    fail(LOCAL_TRANSPORT_CODES.versionMismatch, 'the answering service reports a different model version than the verified binding', {
      reasonType: 'ModelVersion',
      expected: binding.modelVersion,
      actual: typeof envelope.modelVersion === 'string' ? envelope.modelVersion : null,
    });
  }
  if (typeof envelope.modelDigest !== 'string' || envelope.modelDigest !== binding.modelDigest) {
    fail(LOCAL_TRANSPORT_CODES.versionMismatch, 'the answering service reports a different model digest than the verified binding', {
      reasonType: 'ModelDigest',
      expected: binding.modelDigest,
      actual: typeof envelope.modelDigest === 'string' ? envelope.modelDigest : null,
    });
  }

  const candidate = envelope.candidate;
  if (candidate === null || candidate === undefined) {
    fail(LOCAL_TRANSPORT_CODES.malformed, 'the local service answered with a null candidate', {
      reasonType: 'EmptyCandidate',
    });
  }
  if (typeof candidate === 'string' && candidate.trim().length === 0) {
    fail(LOCAL_TRANSPORT_CODES.malformed, 'the local service answered with an empty candidate', {
      reasonType: 'EmptyCandidate',
    });
  }
  if (!isPlainObject(candidate)) {
    fail(LOCAL_TRANSPORT_CODES.malformed, 'the candidate is not a JSON object, so no plan can be read from it', {
      reasonType: 'CandidateNotObject',
    });
  }
  if (Object.keys(candidate).length === 0) {
    fail(LOCAL_TRANSPORT_CODES.malformed, 'the local service answered with an empty candidate object', {
      reasonType: 'EmptyCandidate',
    });
  }

  const usage = buildUsage(envelope.usage, settings.durationMs);
  return deepFreeze({
    receiptType: RESPONSE_RECEIPT_SCHEMA,
    responseStatusType: 'Ok',
    endpoint: { host: settings.endpoint.host, port: settings.endpoint.port, path: settings.endpoint.path },
    rawCandidate: deepFreeze(candidate),
    usage,
    serviceVersion: envelope.serviceVersion,
    modelVersion: envelope.modelVersion,
    modelDigest: envelope.modelDigest,
    versionReceipt: {
      bindingId: binding.bindingId,
      bindingDigest: binding.bindingDigest,
      serviceVersion: envelope.serviceVersion,
      modelVersion: envelope.modelVersion,
      modelDigest: envelope.modelDigest,
    },
    requestBytes: settings.requestBytes,
    responseBytes: settings.responseBytes,
    receivedAt: settings.receivedAt,
    durationMs: settings.durationMs,
    toolExecutionCount: 0,
  });
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

// createLocalTransport(options)
//
//   endpoint          "http://127.0.0.1:8080/infer" | { host, port, path }
//   allowedPorts      the ports the host authorised for this session (required)
//   serviceBinding    the sealed binding createServiceBinding produced
//   maxResponseBytes  default ceiling for one response (default 262144)
//   clock             optional, for deterministic receipts
export function createLocalTransport(options = {}) {
  assertKnownFields(options, ['endpoint', 'allowedPorts', 'serviceBinding', 'maxResponseBytes', 'clock'], 'options');
  const allowedPorts = normalizeAllowedPorts(options.allowedPorts);
  const endpoint = normalizeEndpoint(options.endpoint, allowedPorts);
  if (options.serviceBinding === undefined) {
    fail(LOCAL_TRANSPORT_CODES.bindingUnverified, 'options.serviceBinding is required; an unbound service is never contacted');
  }
  const versionReceipt = verifyServiceBinding(options.serviceBinding, endpoint);
  const maxResponseBytes =
    options.maxResponseBytes === undefined ? 262144 : assertPositiveUInt(options.maxResponseBytes, 'options.maxResponseBytes');
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();

  async function request(payload, requestOptions = {}) {
    assertPlainObject(payload, '$payload');
    assertPlainObject(requestOptions, '$requestOptions');
    for (const key of Object.keys(requestOptions)) {
      if (!REQUEST_OPTION_FIELDS.includes(key)) {
        fail(LOCAL_TRANSPORT_CODES.argument, `$requestOptions has unknown field "${key}"`, { field: key });
      }
    }
    if (requestOptions.timeoutMs === undefined) {
      fail(LOCAL_TRANSPORT_CODES.argument, '$requestOptions.timeoutMs is required; an inference call is never unbounded');
    }
    const timeoutMs = assertPositiveUInt(requestOptions.timeoutMs, '$requestOptions.timeoutMs');
    const ceiling =
      requestOptions.maxResponseBytes === undefined
        ? maxResponseBytes
        : assertPositiveUInt(requestOptions.maxResponseBytes, '$requestOptions.maxResponseBytes');

    let signal = null;
    if (requestOptions.signal !== undefined && requestOptions.signal !== null) {
      signal = requestOptions.signal;
      if (typeof AbortSignal !== 'function' || !(signal instanceof AbortSignal)) {
        fail(LOCAL_TRANSPORT_CODES.argument, '$requestOptions.signal must be an AbortSignal');
      }
      if (signal.aborted) {
        fail(LOCAL_TRANSPORT_CODES.aborted, 'the call was cancelled before the request started', {
          reasonType: 'AlreadyAborted',
        });
      }
    }

    // RFC 8785 on the wire: the bytes the service receives are the bytes the
    // sent-context digest was computed over.
    let bodyText;
    try {
      bodyText = canonicalize(payload);
    } catch (error) {
      fail(LOCAL_TRANSPORT_CODES.argument, `$payload is not canonical JSON: ${error.message}`);
    }
    const requestBytes = Buffer.byteLength(bodyText, 'utf8');
    const startedNs = process.hrtime.bigint();

    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      let timer = null;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        if (signal !== null) signal.removeEventListener('abort', onAbort);
        if (error) rejectPromise(error);
        else resolvePromise(value);
      };

      const client = httpRequest({
        host: endpoint.host,
        port: endpoint.port,
        path: endpoint.path,
        method: 'POST',
        agent: false,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json; charset=utf-8',
          'content-length': requestBytes,
        },
      });

      function onAbort() {
        client.destroy();
        finish(
          new InferenceError(LOCAL_TRANSPORT_CODES.aborted, 'the call was cancelled while the local service was answering', {
            reasonType: 'Aborted',
          }),
        );
      }

      if (signal !== null) signal.addEventListener('abort', onAbort, { once: true });

      timer = setTimeout(() => {
        client.destroy();
        finish(
          new InferenceError(LOCAL_TRANSPORT_CODES.timeout, `the local service did not answer within ${timeoutMs} ms`, {
            reasonType: 'Timeout',
            timeoutMs,
          }),
        );
      }, timeoutMs);

      client.on('error', (error) => {
        // A destroyed client is reported once; the settled guard keeps the
        // timeout or abort reason, which is the more precise one.
        finish(
          new InferenceError(LOCAL_TRANSPORT_CODES.requestFailed, `the loopback request failed: ${error.message}`, {
            reasonType: 'RequestFailed',
            causeCode: typeof error.code === 'string' ? error.code : null,
          }),
        );
      });

      client.on('response', (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          client.destroy();
          finish(
            new InferenceError(
              LOCAL_TRANSPORT_CODES.malformed,
              `the local service answered with HTTP ${response.statusCode}; only a 200 with a JSON envelope is a usable answer`,
              { reasonType: 'HttpStatus', statusCode: response.statusCode },
            ),
          );
          return;
        }
        const chunks = [];
        let bytes = 0;
        response.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > ceiling) {
            response.destroy();
            client.destroy();
            finish(
              new InferenceError(
                LOCAL_TRANSPORT_CODES.responseTooLarge,
                `the local service answered with more than ${ceiling} bytes`,
                { reasonType: 'ResponseTooLarge', maxResponseBytes: ceiling, receivedBytes: bytes },
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', (error) => {
          finish(
            new InferenceError(LOCAL_TRANSPORT_CODES.requestFailed, `the loopback response failed: ${error.message}`, {
              reasonType: 'ResponseFailed',
            }),
          );
        });
        response.on('end', () => {
          const durationMs = Number((process.hrtime.bigint() - startedNs) / 1000000n);
          try {
            const receipt = interpretResponse(Buffer.concat(chunks).toString('utf8'), {
              endpoint,
              versionReceipt,
              requestBytes,
              responseBytes: bytes,
              durationMs,
              receivedAt: isoOf(clock),
            });
            finish(null, receipt);
          } catch (error) {
            finish(error);
          }
        });
      });

      client.end(bodyText);
    });
  }

  return Object.freeze({
    endpoint,
    allowedPorts: Object.freeze([...allowedPorts].sort((left, right) => left - right)),
    versionReceipt,
    request,
    describe() {
      return deepFreeze({
        transportType: 'LoopbackHttp',
        endpoint,
        allowedPorts: Object.freeze([...allowedPorts].sort((left, right) => left - right)),
        versionReceipt,
        maxResponseBytes,
        toolExecutionCount: 0,
      });
    },
  });
}
