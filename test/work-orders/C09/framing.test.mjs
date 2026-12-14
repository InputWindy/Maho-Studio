// C09 - the standard stream framing rules of studio.operator/1.0.
//
// These cases pin the byte level contract: one UTF-8 JSON-RPC object per LF
// terminated line, a frame limit that counts the trailing LF, the frozen error
// classification and the workspace path policy.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_MAX_FRAME_BYTES,
  FrameDecoder,
  MAX_RELATIVE_PATH_LENGTH,
  TransportError,
  assertRelativePath,
  assertStagingLayout,
  checkRelativePath,
  contentForStagingPath,
  decodeFrameBytes,
  encodeFrame,
  isRelativePath,
  negotiateFrameLimit,
  stagingPathForContent,
  validateEnvelope,
} from '../../../sdk/transport/index.mjs';

const encoder = new TextEncoder();

function newDecoder(maxFrameBytes = 4096) {
  const frames = [];
  const errors = [];
  const decoder = new FrameDecoder({
    maxFrameBytes,
    onFrame: (message, envelope) => frames.push({ message, envelope }),
    onError: (error) => errors.push(error),
  });
  return { decoder, frames, errors };
}

function responseText(id, result) {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

test('a frame round trips as one LF terminated JSON object', () => {
  const message = { jsonrpc: '2.0', id: 'req-1', method: 'probe', params: { offerId: 'offer.c09' } };
  const text = encodeFrame(message);
  assert.ok(text.endsWith('\n'));
  assert.equal(text.indexOf('\n'), text.length - 1, 'exactly one trailing LF');
  const decoded = decodeFrameBytes(encoder.encode(text.slice(0, -1)));
  assert.deepEqual(decoded.value, message);
  assert.equal(decoded.envelope.messageType, 'Request');

  const notification = decodeFrameBytes(encoder.encode('{"jsonrpc":"2.0","method":"progress","params":{}}'));
  assert.equal(notification.envelope.messageType, 'Notification');
  const response = decodeFrameBytes(encoder.encode(responseText('req-2', { ok: true })));
  assert.equal(response.envelope.messageType, 'Response');
});

test('the decoder splits one chunk into frames and reassembles a split frame', () => {
  const { decoder, frames, errors } = newDecoder();
  const first = responseText('a', 1);
  const second = responseText('b', 2);
  decoder.feed(encoder.encode(`${first}\n${second}\n`));
  assert.equal(errors.length, 0);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].message.id, 'a');
  assert.equal(frames[1].message.id, 'b');

  const split = newDecoder();
  const text = `${responseText('c', 3)}\n`;
  const bytes = encoder.encode(text);
  split.decoder.feed(bytes.subarray(0, 5));
  assert.equal(split.frames.length, 0);
  split.decoder.feed(bytes.subarray(5, 11));
  assert.equal(split.frames.length, 0);
  split.decoder.feed(bytes.subarray(11));
  assert.equal(split.frames.length, 1);
  assert.equal(split.frames[0].message.id, 'c');
});

test('malformed JSON, empty lines, invalid UTF-8 and partial frames are parse errors', () => {
  const cases = [
    { label: 'malformed JSON', bytes: encoder.encode('{"jsonrpc":"2.0",\n') },
    { label: 'empty line', bytes: encoder.encode('\n') },
    { label: 'invalid UTF-8', bytes: Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a]) },
    { label: 'raw newline inside a string', bytes: encoder.encode('{"jsonrpc":"2.0","id":"a\nb"}\n') },
  ];
  for (const entry of cases) {
    const { decoder, frames, errors } = newDecoder();
    decoder.feed(entry.bytes);
    assert.equal(frames.length, 0, entry.label);
    assert.equal(errors.length, 1, entry.label);
    assert.equal(errors[0].code, -32700, entry.label);
    assert.equal(errors[0].fatal, true, entry.label);
  }

  const partial = newDecoder();
  partial.decoder.feed(encoder.encode('{"jsonrpc":"2.0","id":"a"}'));
  partial.decoder.end();
  assert.equal(partial.errors.length, 1);
  assert.equal(partial.errors[0].reasonType, 'IncompleteFrame');
  assert.equal(partial.errors[0].code, -32700);
});

test('a batch array and a malformed envelope are invalid requests', () => {
  const cases = [
    { label: 'batch array', text: '[{"jsonrpc":"2.0","id":"a","method":"probe","params":{}}]' },
    { label: 'missing jsonrpc', text: '{"id":"a","method":"probe","params":{}}' },
    { label: 'wrong jsonrpc', text: '{"jsonrpc":"1.0","id":"a","method":"probe","params":{}}' },
    { label: 'both result and error', text: '{"jsonrpc":"2.0","id":"a","result":1,"error":{"code":1,"message":"x"}}' },
    { label: 'positional params', text: '{"jsonrpc":"2.0","id":"a","method":"probe","params":[]}' },
    { label: 'unknown member', text: '{"jsonrpc":"2.0","id":"a","method":"probe","params":{},"extra":1}' },
    { label: 'numeric id', text: '{"jsonrpc":"2.0","id":7,"method":"probe","params":{}}' },
    { label: 'request with result', text: '{"jsonrpc":"2.0","id":"a","method":"probe","params":{},"result":1}' },
  ];
  for (const entry of cases) {
    const { decoder, frames, errors } = newDecoder();
    decoder.feed(encoder.encode(`${entry.text}\n`));
    assert.equal(frames.length, 0, entry.label);
    assert.equal(errors.length, 1, entry.label);
    assert.equal(errors[0].code, -32600, entry.label);
  }
});

test('a repeated member name is refused before the frame is trusted', () => {
  const { decoder, errors, frames } = newDecoder();
  decoder.feed(encoder.encode('{"jsonrpc":"2.0","id":"a","method":"probe","method":"cancel","params":{}}\n'));
  assert.equal(frames.length, 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, -32700);
  assert.equal(errors[0].reasonType, 'DuplicateMember');
});

test('an unpaired surrogate is a parse error, not a silent replacement', () => {
  const { decoder, errors, frames } = newDecoder();
  decoder.feed(encoder.encode('{"jsonrpc":"2.0","id":"a","method":"probe","params":{"offerId":"\\ud800"}}\n'));
  assert.equal(frames.length, 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, -32700);
  assert.equal(errors[0].reasonType, 'InvalidUnicode');
});

test('maxFrameBytes counts the trailing LF and is enforced exactly', () => {
  const max = 256;
  const prefix = '{"jsonrpc":"2.0","id":"a","result":"';
  const suffix = '"}';
  const exact = `${prefix}${'x'.repeat(max - 1 - prefix.length - suffix.length)}${suffix}`;
  assert.equal(encoder.encode(exact).length, max - 1);

  const accepted = newDecoder(max);
  accepted.decoder.feed(encoder.encode(`${exact}\n`));
  assert.equal(accepted.errors.length, 0);
  assert.equal(accepted.frames.length, 1);

  const rejected = newDecoder(max);
  rejected.decoder.feed(encoder.encode(`${exact}x\n`));
  assert.equal(rejected.frames.length, 0);
  assert.equal(rejected.errors.length, 1);
  assert.equal(rejected.errors[0].code, -32600);
  assert.equal(rejected.errors[0].reasonType, 'FrameTooLarge');

  assert.throws(() => encodeFrame({ jsonrpc: '2.0', id: 'a', result: 'x'.repeat(max) }, max), (error) => {
    assert.ok(error instanceof TransportError);
    assert.equal(error.reasonType, 'FrameTooLarge');
    return true;
  });
});

test('an oversized line is refused once and the stream is isolated', () => {
  const { decoder, frames, errors } = newDecoder(128);
  decoder.feed(encoder.encode('x'.repeat(400)));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].reasonType, 'FrameTooLarge');
  assert.equal(decoder.corrupted, true);
  decoder.feed(encoder.encode('\n'));
  decoder.feed(encoder.encode(`${responseText('late', 1)}\n`));
  assert.equal(frames.length, 0, 'a corrupted stream delivers no further frames');
  assert.equal(errors.length, 1);
});

test('the session frame limit is the smaller of the two offers', () => {
  assert.equal(negotiateFrameLimit(1024 * 1024, 65536), 65536);
  assert.equal(negotiateFrameLimit(65536, 1024 * 1024), 65536);
  assert.equal(DEFAULT_MAX_FRAME_BYTES, 1024 * 1024);
  assert.throws(() => negotiateFrameLimit(0, 1024), (error) => error.code === -32602);
  assert.throws(() => negotiateFrameLimit(1024, 3), (error) => error.code === -32602);
});

test('the envelope check reports the message classification', () => {
  assert.equal(validateEnvelope({ jsonrpc: '2.0', id: 'a', method: 'hello', params: {} }).messageType, 'Request');
  assert.equal(validateEnvelope({ jsonrpc: '2.0', method: 'progress', params: {} }).messageType, 'Notification');
  assert.equal(validateEnvelope({ jsonrpc: '2.0', id: 'a', result: {} }).messageType, 'Response');
  assert.throws(() => validateEnvelope(null), (error) => error.code === -32600);
});

test('workspace paths are forward slash relative and staging is frozen', () => {
  assert.equal(isRelativePath('inputs/源 文件.txt'), true);
  assert.equal(checkRelativePath('inputs/源 文件.txt'), null);
  // The drive letter is assembled at run time so this source file never contains
  // the shape of a machine absolute path.
  const drivePath = `${'C'}:${'/'}drive.txt`;
  const rejected = [
    '../escape.txt',
    'a\\b.txt',
    drivePath,
    '/absolute.txt',
    'a//b.txt',
    'a/./b.txt',
    '',
    'con.txt',
    'a:b.txt',
    `${'x'.repeat(MAX_RELATIVE_PATH_LENGTH + 1)}`,
  ];
  for (const value of rejected) {
    assert.notEqual(checkRelativePath(value), null, `expected ${JSON.stringify(value.slice(0, 24))} to be refused`);
  }
  assert.throws(() => assertRelativePath('a/../b'), (error) => error.code === -32602);

  const content = `sha256:${'a'.repeat(64)}`;
  assert.equal(stagingPathForContent(content), `staging/sha256/${'a'.repeat(64)}`);
  assert.equal(contentForStagingPath(`staging/sha256/${'a'.repeat(64)}`), content);
  assert.equal(contentForStagingPath(`inputs/sha256/${'a'.repeat(64)}`), null);
  assert.throws(() => assertStagingLayout('staging/output.txt'), (error) => error.reasonType === 'StagingLayout');
  assert.throws(() => stagingPathForContent('not-a-digest'), (error) => error.reasonType === 'StagingLayout');
});
