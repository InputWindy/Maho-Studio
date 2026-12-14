// NDJSON framing for the studio.operator/1.0 standard stream binding.
//
// One JSON-RPC 2.0 object per line, UTF-8, terminated by a single LF. This module
// owns the byte level rules and nothing else:
//
//   * a frame is rejected before decoding when the bytes including the trailing
//     LF exceed the Session's maxFrameBytes;
//   * a frame that is not valid UTF-8, that repeats a member name, that contains a
//     lone surrogate or that is not valid JSON is a parse error (-32700);
//   * a frame that parses but is not a JSON-RPC request, notification or response
//     is an invalid request (-32600); a batch array is refused outright because
//     the binding transfers exactly one object per line;
//   * every failed frame is classified and, unless it is a request level fault,
//     marks the connection unusable.
//
// No Node built-in is imported here: byte accounting, UTF-8 decoding and JSON
// parsing all use web standard globals, so the same code runs in any host that
// provides a byte stream.

import { assertWellFormedString } from '../../src/core/canonical.mjs';
import { JSONRPC_ERRORS, TransportError } from './errors.mjs';

export const JSONRPC_VERSION = '2.0';
export const PROTOCOL_NAME = 'studio.operator/1.0';
export const FRAME_TERMINATOR = 0x0a;
export const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;
export const MIN_MAX_FRAME_BYTES = 64;
export const MAX_MAX_FRAME_BYTES = 64 * 1024 * 1024;
export const MAX_IDENTIFIER_LENGTH = 128;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const hasOwn = Object.prototype.hasOwnProperty;

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function has(object, key) {
  return hasOwn.call(object, key);
}

/** maxFrameBytes is a positive integer counting the trailing LF. */
export function assertFrameLimit(value, label = 'maxFrameBytes') {
  if (!Number.isSafeInteger(value) || value < MIN_MAX_FRAME_BYTES || value > MAX_MAX_FRAME_BYTES) {
    throw new TransportError(
      JSONRPC_ERRORS.INVALID_PARAMS,
      'InvalidParams',
      `${label} must be an integer between ${MIN_MAX_FRAME_BYTES} and ${MAX_MAX_FRAME_BYTES}`,
      { fatal: false },
    );
  }
  return value;
}

/** The Session uses the smaller of the two offers; neither side may raise it. */
export function negotiateFrameLimit(hostLimit, pluginLimit) {
  return Math.min(assertFrameLimit(hostLimit, 'host maxFrameBytes'), assertFrameLimit(pluginLimit, 'plugin maxFrameBytes'));
}

function isIdentifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_IDENTIFIER_LENGTH;
}

function exactMembers(value, allowed, required, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', `${label} carries the unknown member "${key}"`);
    }
  }
  for (const key of required) {
    if (!has(value, key)) {
      throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', `${label} is missing "${key}"`);
    }
  }
}

function validateErrorObject(error) {
  if (!isPlainObject(error)) {
    throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', 'error must be an object');
  }
  exactMembers(error, ['code', 'message', 'data'], ['code', 'message'], 'error');
  if (!Number.isInteger(error.code)) {
    throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', 'error.code must be an integer');
  }
  if (typeof error.message !== 'string') {
    throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', 'error.message must be a string');
  }
}

/**
 * Structural check of one decoded object.
 *
 * The binding uses named members only, so `params` must be an object. An array
 * `params` is the positional JSON-RPC form, which this protocol does not define.
 */
export function validateEnvelope(message) {
  if (Array.isArray(message)) {
    throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', 'A batch array is not a valid frame');
  }
  if (!isPlainObject(message)) {
    throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', 'A frame must carry exactly one JSON object');
  }
  if (message.jsonrpc !== JSONRPC_VERSION) {
    throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', `jsonrpc must be "${JSONRPC_VERSION}"`);
  }

  const hasMethod = has(message, 'method');
  const hasResult = has(message, 'result');
  const hasError = has(message, 'error');

  if (hasMethod) {
    exactMembers(message, ['jsonrpc', 'id', 'method', 'params'], ['jsonrpc', 'method'], 'request');
    if (hasResult || hasError) {
      throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', 'A request may not carry result or error');
    }
    if (!isIdentifier(message.method)) {
      throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', 'method must be a non-empty string');
    }
    if (has(message, 'params') && !isPlainObject(message.params)) {
      throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', 'params must be an object');
    }
    if (has(message, 'id') && !isIdentifier(message.id)) {
      throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', 'id must be a non-empty string');
    }
    return { messageType: has(message, 'id') ? 'Request' : 'Notification' };
  }

  if (hasResult || hasError) {
    exactMembers(message, ['jsonrpc', 'id', 'result', 'error'], ['jsonrpc', 'id'], 'response');
    if (hasResult && hasError) {
      throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', 'A response may not carry both result and error');
    }
    // JSON-RPC 2.0 uses a null id when the request id could not be recovered
    // (a parse error or an invalid request); every correlated answer carries a
    // non-empty string.
    if (message.id !== null && !isIdentifier(message.id)) {
      throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', 'A response id must be a non-empty string or null');
    }
    if (hasError) validateErrorObject(message.error);
    return { messageType: 'Response' };
  }

  throw new TransportError(JSONRPC_ERRORS.INVALID_REQUEST, 'InvalidRequest', 'A frame must be a request, a notification or a response');
}

// `JSON.parse` cannot see a repeated member, so the raw text is scanned once
// before parsing. The scan only tracks object member names; it never builds a
// value, and JSON.parse stays the authoritative decoder.
function scanForDuplicateMembers(text) {
  let index = 0;
  const parseFailure = (message) =>
    new TransportError(JSONRPC_ERRORS.PARSE_ERROR, 'ParseError', message);

  const skipWhitespace = () => {
    while (index < text.length) {
      const code = text.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1;
      else break;
    }
  };

  const parseString = () => {
    // text[index] === '"'
    index += 1;
    let result = '';
    while (index < text.length) {
      const character = text[index];
      if (character === '"') {
        index += 1;
        return result;
      }
      if (character === '\\') {
        const escape = text[index + 1];
        index += 2;
        if (escape === 'u') {
          const hex = text.slice(index, index + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw parseFailure('malformed unicode escape');
          result += String.fromCharCode(parseInt(hex, 16));
          index += 4;
        } else {
          result += escape;
        }
        continue;
      }
      result += character;
      index += 1;
    }
    throw parseFailure('unterminated string');
  };

  const expectWord = (word) => {
    if (!text.startsWith(word, index)) throw parseFailure(`expected ${word}`);
    index += word.length;
  };

  const parseNumber = () => {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(index));
    if (match === null) throw parseFailure('malformed number');
    index += match[0].length;
  };

  const parseObject = (path) => {
    index += 1;
    const keys = new Set();
    skipWhitespace();
    if (text[index] === '}') {
      index += 1;
      return;
    }
    for (;;) {
      skipWhitespace();
      if (text[index] !== '"') throw parseFailure('object member name must be a string');
      const key = parseString();
      if (keys.has(key)) {
        throw new TransportError(JSONRPC_ERRORS.PARSE_ERROR, 'DuplicateMember', `duplicate member "${key}" in ${path}`);
      }
      keys.add(key);
      skipWhitespace();
      if (text[index] !== ':') throw parseFailure('expected ":" after a member name');
      index += 1;
      parseValue(`${path}.${key}`);
      skipWhitespace();
      if (text[index] === ',') {
        index += 1;
        continue;
      }
      if (text[index] === '}') {
        index += 1;
        return;
      }
      throw parseFailure('expected "," or "}" in an object');
    }
  };

  const parseArray = (path) => {
    index += 1;
    skipWhitespace();
    if (text[index] === ']') {
      index += 1;
      return;
    }
    for (let position = 0; ; position += 1) {
      parseValue(`${path}[${position}]`);
      skipWhitespace();
      if (text[index] === ',') {
        index += 1;
        continue;
      }
      if (text[index] === ']') {
        index += 1;
        return;
      }
      throw parseFailure('expected "," or "]" in an array');
    }
  };

  const parseValue = (path) => {
    skipWhitespace();
    const character = text[index];
    if (character === '{') return parseObject(path);
    if (character === '[') return parseArray(path);
    if (character === '"') {
      parseString();
      return undefined;
    }
    if (character === 't') return expectWord('true');
    if (character === 'f') return expectWord('false');
    if (character === 'n') return expectWord('null');
    parseNumber();
    return undefined;
  };

  parseValue('$');
  skipWhitespace();
  if (index !== text.length) throw parseFailure('trailing bytes after the top level value');
}

export function assertWellFormedValue(value, path = '$') {
  if (typeof value === 'string') {
    assertWellFormedString(value, path);
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) assertWellFormedValue(value[index], `${path}[${index}]`);
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      assertWellFormedString(key, `${path} key`);
      assertWellFormedValue(value[key], `${path}.${key}`);
    }
  }
}

function toBytes(chunk) {
  if (typeof chunk === 'string') return encoder.encode(chunk);
  if (chunk instanceof Uint8Array) return chunk;
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  throw new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'InternalError', 'A framed channel only accepts byte chunks');
}

/** Decode one frame's bytes into a validated JSON-RPC object. */
export function decodeFrameBytes(frameBytes) {
  if (frameBytes.length === 0) {
    throw new TransportError(JSONRPC_ERRORS.PARSE_ERROR, 'ParseError', 'An empty line is not a JSON-RPC frame');
  }
  let text;
  try {
    text = decoder.decode(frameBytes);
  } catch {
    throw new TransportError(JSONRPC_ERRORS.PARSE_ERROR, 'ParseError', 'The frame is not valid UTF-8');
  }
  scanForDuplicateMembers(text);
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new TransportError(JSONRPC_ERRORS.PARSE_ERROR, 'ParseError', `The frame is not valid JSON: ${error.message}`);
  }
  try {
    assertWellFormedValue(value);
  } catch (error) {
    throw new TransportError(JSONRPC_ERRORS.PARSE_ERROR, 'InvalidUnicode', `The frame carries an unpaired surrogate: ${error.message}`);
  }
  const envelope = validateEnvelope(value);
  return { value, envelope };
}

/**
 * Incremental decoder. `feed` accepts byte chunks in arrival order and calls
 * `onFrame` for every complete line; a failure is reported once through
 * `onError` and (unless it is a request level fault) ends the stream.
 */
export class FrameDecoder {
  constructor(options = {}) {
    this.maxFrameBytes = assertFrameLimit(options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES);
    this.onFrame = typeof options.onFrame === 'function' ? options.onFrame : () => {};
    this.onError = typeof options.onError === 'function' ? options.onError : () => {};
    this.data = new Uint8Array(1024);
    this.length = 0;
    this.discarding = false;
    this.failed = false;
    this.closed = false;
    this.frameCount = 0;
    this.byteCount = 0;
  }

  get corrupted() {
    return this.failed;
  }

  append(bytes) {
    if (this.length + bytes.length > this.data.length) {
      let capacity = this.data.length * 2;
      while (capacity < this.length + bytes.length) capacity *= 2;
      const grown = new Uint8Array(capacity);
      grown.set(this.data.subarray(0, this.length), 0);
      this.data = grown;
    }
    this.data.set(bytes, this.length);
    this.length += bytes.length;
  }

  indexOfTerminator() {
    for (let index = 0; index < this.length; index += 1) {
      if (this.data[index] === FRAME_TERMINATOR) return index;
    }
    return -1;
  }

  drop(count) {
    this.data.copyWithin(0, count, this.length);
    this.length -= count;
  }

  fail(error) {
    this.failed = true;
    this.discarding = false;
    this.onError(error);
  }

  feed(chunk) {
    if (this.closed || this.failed) return;
    const bytes = toBytes(chunk);
    this.byteCount += bytes.length;
    this.append(bytes);
    for (;;) {
      if (this.failed) return;
      if (this.discarding) {
        const terminator = this.indexOfTerminator();
        if (terminator === -1) {
          this.length = 0;
          return;
        }
        this.drop(terminator + 1);
        this.discarding = false;
        continue;
      }
      const terminator = this.indexOfTerminator();
      if (terminator === -1) {
        // The line is still growing. If it can no longer fit the limit, the
        // frame is refused now instead of buffering unbounded input.
        if (this.length + 1 > this.maxFrameBytes) {
          this.fail(
            new TransportError(
              JSONRPC_ERRORS.INVALID_REQUEST,
              'FrameTooLarge',
              `The frame exceeds maxFrameBytes (${this.maxFrameBytes}) including the trailing LF`,
            ),
          );
          this.discarding = true;
          this.length = 0;
        }
        return;
      }
      if (terminator + 1 > this.maxFrameBytes) {
        this.fail(
          new TransportError(
            JSONRPC_ERRORS.INVALID_REQUEST,
            'FrameTooLarge',
            `The frame is ${terminator + 1} bytes including the trailing LF, above maxFrameBytes (${this.maxFrameBytes})`,
          ),
        );
        this.drop(terminator + 1);
        return;
      }
      const frameBytes = this.data.slice(0, terminator);
      this.drop(terminator + 1);
      this.frameCount += 1;
      let decoded;
      try {
        decoded = decodeFrameBytes(frameBytes);
      } catch (error) {
        this.fail(error);
        return;
      }
      try {
        this.onFrame(decoded.value, decoded.envelope);
      } catch (error) {
        this.fail(
          error instanceof TransportError
            ? error
            : new TransportError(JSONRPC_ERRORS.INTERNAL_ERROR, 'InternalError', String(error && error.message)),
        );
        return;
      }
    }
  }

  /** Signal the end of the byte stream. A partial line is a truncated frame. */
  end() {
    if (this.closed) return;
    this.closed = true;
    if (this.failed || this.discarding) return;
    if (this.length > 0) {
      this.fail(
        new TransportError(
          JSONRPC_ERRORS.PARSE_ERROR,
          'IncompleteFrame',
          'The byte stream ended in the middle of a frame; every frame must end with LF',
        ),
      );
    }
  }
}

function assertEncodable(message) {
  validateEnvelope(message);
  try {
    assertWellFormedValue(message);
  } catch (error) {
    throw new TransportError(JSONRPC_ERRORS.INVALID_PARAMS, 'InvalidUnicode', `The message carries an unpaired surrogate: ${error.message}`, {
      fatal: false,
    });
  }
}

/** Serialize one message into a single LF terminated UTF-8 frame. */
export function encodeFrame(message, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES) {
  const limit = assertFrameLimit(maxFrameBytes);
  assertEncodable(message);
  const text = `${JSON.stringify(message)}\n`;
  const bytes = encoder.encode(text);
  if (bytes.length > limit) {
    throw new TransportError(
      JSONRPC_ERRORS.INVALID_REQUEST,
      'FrameTooLarge',
      `The encoded frame is ${bytes.length} bytes including the trailing LF, above maxFrameBytes (${limit})`,
      { fatal: false },
    );
  }
  return text;
}

export function encodeFrameBytes(message, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES) {
  return encoder.encode(encodeFrame(message, maxFrameBytes));
}

export function encodeSuccess(id, result, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES) {
  return encodeFrame({ jsonrpc: JSONRPC_VERSION, id, result }, maxFrameBytes);
}

export function encodeError(id, code, message, options = {}) {
  const error = { code, message };
  if (options.data !== undefined && options.data !== null) error.data = options.data;
  return encodeFrame({ jsonrpc: JSONRPC_VERSION, id: id ?? null, error }, options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES);
}

export function encodeNotification(method, params, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES) {
  return encodeFrame({ jsonrpc: JSONRPC_VERSION, method, params }, maxFrameBytes);
}
