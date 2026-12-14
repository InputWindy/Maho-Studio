// C09 - JSON-RPC 2.0 correlation, negotiation and isolation over a duplex pair.
//
// Every case runs the real client and the real server against in-process
// pass-through streams, so the adapter logic is exercised without a child
// process. The process boundary itself is covered by the worker host cases.

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createRpcClient, createRpcServer, serveExecutor } from '../../../sdk/transport/index.mjs';

const PROTOCOL = 'studio.operator/1.0';
const MANIFEST = `sha256:${'a'.repeat(64)}`;
const ENVIRONMENT = `sha256:${'b'.repeat(64)}`;
const OPERATOR_DIGEST = `sha256:${'c'.repeat(64)}`;
const PACKAGE_DIGEST = `sha256:${'d'.repeat(64)}`;

const PROVIDER = {
  manifest: MANIFEST,
  packageDigest: PACKAGE_DIGEST,
  offerId: 'offer.c09',
  environment: ENVIRONMENT,
};

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function createExecutor(overrides = {}) {
  const calls = [];
  const executor = {
    calls,
    hello(request) {
      calls.push('hello');
      return {
        protocol: PROTOCOL,
        features: [],
        maxFrameBytes: Math.min(request.maxFrameBytes, 65536),
        manifest: MANIFEST,
      };
    },
    probe(offerId) {
      calls.push(`probe:${offerId}`);
      return { offerId, availabilityType: 'Ready', environment: ENVIRONMENT, diagnostics: [] };
    },
    async execute(request, helpers) {
      calls.push(`execute:${request.workspace.attemptId}`);
      helpers.progress({ attemptId: request.workspace.attemptId, completed: 1, total: 2, message: 'half' });
      return { statusType: 'Failed', diagnostics: [] };
    },
    suspend() {
      calls.push('suspend');
      return { received: true };
    },
    cancel() {
      calls.push('cancel');
      return { received: true };
    },
    reconcile() {
      calls.push('reconcile');
      return { statusType: 'Unknown', diagnostics: [] };
    },
    ...overrides,
  };
  return executor;
}

function executeRequest(attemptId = 'attempt-1') {
  return {
    invocation: {
      attempt: { runId: 'run.1', taskId: 'task.1', attemptId, planRevision: 1 },
      provider: PROVIDER,
      operator: { id: 'operator.test', version: '1.0.0', digest: OPERATOR_DIGEST },
      inputs: {},
      grantId: 'grant.1',
      deadline: '2030-01-01T00:00:00.000Z',
      limits: {},
      effectType: 'Compute',
    },
    workspace: { attemptId, inputs: [], staging: 'staging' },
  };
}

function createChannel(executor, options = {}) {
  const toPlugin = new PassThrough();
  const fromPlugin = new PassThrough();
  const connection = serveExecutor(executor, { readable: toPlugin, writable: fromPlugin }, options.server ?? {});
  const client = createRpcClient({
    readable: fromPlugin,
    writable: toPlugin,
    expectedManifest: options.expectedManifest === undefined ? MANIFEST : options.expectedManifest,
    ...(options.client ?? {}),
  });
  return { connection, client, toPlugin, fromPlugin };
}

function createRawChannel(executor, options = {}) {
  const toPlugin = new PassThrough();
  const fromPlugin = new PassThrough();
  const connection = serveExecutor(executor, { readable: toPlugin, writable: fromPlugin }, options.server ?? {});
  const received = [];
  let buffer = '';
  fromPlugin.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const index = buffer.indexOf('\n');
      if (index < 0) break;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      received.push(JSON.parse(line));
    }
  });
  return {
    connection,
    received,
    send(message) {
      toPlugin.write(`${JSON.stringify(message)}\n`);
    },
    sendRaw(text) {
      toPlugin.write(text);
    },
    end() {
      toPlugin.end();
    },
    async waitFor(predicate, timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const hit = received.find(predicate);
        if (hit !== undefined) return hit;
        if (Date.now() > deadline) {
          throw new Error(`timed out; received ${JSON.stringify(received).slice(0, 500)}`);
        }
        await delay(5);
      }
    },
  };
}

function helloFrame(id = 'hello-1', overrides = {}) {
  return {
    jsonrpc: '2.0',
    id,
    method: 'hello',
    params: { protocols: [PROTOCOL], features: [], maxFrameBytes: 65536, ...overrides },
  };
}

// Acts as the plugin side of the wire: answers exactly what the handler returns.
function createFakePlugin(handler, clientOptions = {}) {
  const hostOut = new PassThrough();
  const pluginOut = new PassThrough();
  const received = [];
  let buffer = '';
  hostOut.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const index = buffer.indexOf('\n');
      if (index < 0) break;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      const message = JSON.parse(line);
      received.push(message);
      const reply = handler(message);
      if (reply !== null && reply !== undefined) {
        pluginOut.write(`${typeof reply === 'string' ? reply : JSON.stringify(reply)}\n`);
      }
    }
  });
  const client = createRpcClient({
    readable: pluginOut,
    writable: hostOut,
    expectedManifest: MANIFEST,
    ...clientOptions,
  });
  return { client, received, write: (text) => pluginOut.write(text) };
}

test('hello negotiates the protocol, an empty feature set and the smaller frame limit', async () => {
  const executor = createExecutor();
  const { client, connection } = createChannel(executor, { server: { maxFrameBytes: 32768 } });
  const session = await client.start();
  assert.deepEqual(session, { protocol: PROTOCOL, features: [], maxFrameBytes: 32768, manifest: MANIFEST });
  assert.equal(client.maxFrameBytes, 32768);
  assert.deepEqual(executor.calls, ['hello']);
  const probe = await client.probe('offer.c09');
  assert.equal(probe.availabilityType, 'Ready');
  assert.deepEqual(executor.calls, ['hello', 'probe:offer.c09']);
  client.close('Done');
  await connection.completion;
});

test('no common protocol is refused with -32001 and closes the connection', async () => {
  const executor = createExecutor();
  const { client } = createChannel(executor, { client: { protocols: ['studio.operator/9.9'] } });
  await assert.rejects(client.start(), (error) => {
    assert.equal(error.code, -32001);
    assert.equal(error.reasonType, 'HandshakeRejected');
    return true;
  });
  assert.equal(client.corrupted, true);
  assert.equal(client.corruption.code, -32001);
});

test('a non empty feature set is refused with -32001', async () => {
  const raw = createRawChannel(createExecutor());
  raw.send(helloFrame('h1', { features: ['studio.feature.fancy'] }));
  const error = await raw.waitFor((message) => message.id === 'h1');
  assert.equal(error.error.code, -32001);
  await raw.connection.completion;
  assert.equal(raw.connection.session, null);
});

test('a request before hello is an invalid request', async () => {
  const raw = createRawChannel(createExecutor());
  raw.send({ jsonrpc: '2.0', id: 'p1', method: 'probe', params: { offerId: 'offer.c09' } });
  const answer = await raw.waitFor((message) => message.id === 'p1');
  assert.equal(answer.error.code, -32600);
  await raw.connection.completion;
});

test('unknown method, invalid params and a second execute are request level failures', async () => {
  let release;
  const executor = createExecutor({
    execute() {
      return new Promise((resolve) => {
        release = () => resolve({ statusType: 'Failed', diagnostics: [] });
      });
    },
  });
  const raw = createRawChannel(executor);
  raw.send(helloFrame('h1'));
  const session = await raw.waitFor((message) => message.id === 'h1');
  assert.equal(session.result.protocol, PROTOCOL);

  raw.send({ jsonrpc: '2.0', id: 'r2', method: 'teleport', params: {} });
  assert.equal((await raw.waitFor((message) => message.id === 'r2')).error.code, -32601);

  raw.send({ jsonrpc: '2.0', id: 'r3', method: 'probe', params: {} });
  assert.equal((await raw.waitFor((message) => message.id === 'r3')).error.code, -32602);

  raw.send({ jsonrpc: '2.0', id: 'r4', method: 'execute', params: executeRequest('attempt-a') });
  raw.send({ jsonrpc: '2.0', id: 'r5', method: 'execute', params: executeRequest('attempt-b') });
  const second = await raw.waitFor((message) => message.id === 'r5');
  assert.equal(second.error.code, -32600);
  assert.match(second.error.message, /in flight/);
  release();
  const first = await raw.waitFor((message) => message.id === 'r4');
  assert.equal(first.result.statusType, 'Failed');
  raw.end();
  await raw.connection.completion;
});

test('progress is a notification and arrives before the terminal answer', async () => {
  const progress = [];
  const executor = createExecutor({
    async execute(request, helpers) {
      helpers.progress({ attemptId: request.workspace.attemptId, completed: 1, total: 2 });
      helpers.progress({ attemptId: request.workspace.attemptId, completed: 2, total: 2, message: '完成' });
      return { statusType: 'Suspended', diagnostics: [] };
    },
  });
  const { client } = createChannel(executor, { client: { onProgress: (entry) => progress.push(entry) } });
  await client.start();
  const outcome = await client.execute(executeRequest('attempt-p'));
  assert.equal(outcome.statusType, 'Suspended');
  assert.deepEqual(
    progress.map((entry) => entry.completed),
    [1, 2],
  );
  assert.equal(progress[1].message, '完成');
  client.close();
});

test('suspend and cancel are answered while execute is in flight', async () => {
  const calls = [];
  let release;
  const executor = createExecutor({
    execute(request) {
      calls.push(`execute:${request.workspace.attemptId}`);
      return new Promise((resolve) => {
        release = () => resolve({ statusType: 'Cancelled', diagnostics: [] });
      });
    },
    cancel() {
      calls.push('cancel');
      return { received: true };
    },
    suspend() {
      calls.push('suspend');
      return { received: true };
    },
  });
  const { client } = createChannel(executor);
  await client.start();
  const pending = client.execute(executeRequest('attempt-c'));
  await delay(30);
  const ack = await client.cancel('attempt-c');
  assert.deepEqual(ack, { received: true });
  const suspended = await client.suspend('attempt-c');
  assert.deepEqual(suspended, { received: true });
  release();
  const outcome = await pending;
  assert.equal(outcome.statusType, 'Cancelled');
  assert.deepEqual(calls, ['execute:attempt-c', 'cancel', 'suspend']);
  assert.deepEqual(await client.cancel('attempt-other'), { received: false });
  client.close();
});

test('reconcile is dispatched to the executor and validated', async () => {
  const executor = createExecutor({
    reconcile(request) {
      return { statusType: 'NotApplied', operationId: request.intent.operationId, request: request.intent.request, evidence: { content: `sha256:${'e'.repeat(64)}`, bytes: 3, dependencies: [] } };
    },
  });
  const { client } = createChannel(executor, { expectedManifest: null });
  await client.start();
  const intent = {
    operationId: 'op-1',
    attemptId: 'attempt-r',
    target: { resourceId: 'resource.c09', expectedRevision: null },
    request: `sha256:${'f'.repeat(64)}`,
    provider: PROVIDER,
  };
  const reconciliation = await client.reconcile({
    intent,
    workspace: { attemptId: 'attempt-r', inputs: [], staging: 'staging' },
  });
  assert.equal(reconciliation.statusType, 'NotApplied');
  assert.equal(reconciliation.operationId, 'op-1');
  client.close();
});

test('a manifest mismatch is refused by the client with -32001', async () => {
  const executor = createExecutor({
    hello(request) {
      return {
        protocol: PROTOCOL,
        features: [],
        maxFrameBytes: Math.min(request.maxFrameBytes, 65536),
        manifest: `sha256:${'9'.repeat(64)}`,
      };
    },
  });
  const { client } = createChannel(executor, { expectedManifest: MANIFEST });
  await assert.rejects(client.start(), (error) => {
    assert.equal(error.code, -32001);
    assert.equal(error.reasonType, 'ManifestMismatch');
    return true;
  });
  assert.equal(client.corrupted, true);
});

test('garbage bytes on the wire isolate the connection and reject the pending request', async () => {
  const executor = createExecutor({ execute: () => new Promise(() => {}) });
  const { client, fromPlugin } = createChannel(executor);
  await client.start();
  const pending = client.execute(executeRequest('attempt-g'));
  await delay(20);
  fromPlugin.write('this is not a JSON-RPC frame\n');
  await assert.rejects(pending, (error) => {
    assert.equal(error.reasonType, 'ProtocolCorrupted');
    assert.equal(error.code, -32700);
    assert.equal(error.details.frameReasonType, 'ParseError');
    return true;
  });
  assert.equal(client.corrupted, true);
  assert.equal(client.corruption.code, -32700);
  assert.equal(client.closed, true);
});

test('an oversized frame is isolated with -32600', async () => {
  const executor = createExecutor({ execute: () => new Promise(() => {}) });
  const { client, fromPlugin } = createChannel(executor, { client: { maxFrameBytes: 4096 }, server: { maxFrameBytes: 4096 } });
  await client.start();
  const pending = client.execute(executeRequest('attempt-o'));
  await delay(20);
  fromPlugin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'x', result: 'y'.repeat(8192) })}\n`);
  await assert.rejects(pending, (error) => {
    assert.equal(error.reasonType, 'ProtocolCorrupted');
    assert.equal(error.code, -32600);
    assert.equal(error.details.frameReasonType, 'FrameTooLarge');
    return true;
  });
});

test('an uncorrelated response isolates the connection', async () => {
  const executor = createExecutor({ execute: () => new Promise(() => {}) });
  const { client, fromPlugin } = createChannel(executor);
  await client.start();
  const pending = client.execute(executeRequest('attempt-u'));
  await delay(20);
  fromPlugin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'req-999', result: { statusType: 'Failed', diagnostics: [] } })}\n`);
  await assert.rejects(pending, (error) => error.reasonType === 'ProtocolCorrupted');
  assert.equal(client.corruption.details.frameReasonType, 'UncorrelatedResponse');
});

test('the adapter refuses to emit an invalid outcome and reports an internal error', async () => {
  const executor = createExecutor({ execute: () => ({ statusType: 'Produced' }) });
  const { client, connection } = createChannel(executor);
  await client.start();
  await assert.rejects(client.execute(executeRequest('attempt-m')), (error) => {
    assert.equal(error.code, -32603);
    return true;
  });
  await connection.completion;
});

test('a malformed result from the peer isolates the connection', async () => {
  const fake = createFakePlugin((message) => {
    if (message.method === 'hello') {
      return {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocol: PROTOCOL, features: [], maxFrameBytes: 65536, manifest: MANIFEST },
      };
    }
    if (message.method === 'execute') {
      return { jsonrpc: '2.0', id: message.id, result: { statusType: 'Produced' } };
    }
    return null;
  });
  await fake.client.start();
  await assert.rejects(fake.client.execute(executeRequest('attempt-m')), (error) => {
    assert.equal(error.reasonType, 'ProtocolCorrupted');
    assert.equal(error.code, -32603);
    return true;
  });
  assert.equal(fake.client.corrupted, true);
});

test('the server refuses a frame it cannot decode and answers with a null id', async () => {
  const raw = createRawChannel(createExecutor());
  raw.sendRaw('{not json}\n');
  const answer = await raw.waitFor((message) => message.error !== undefined);
  assert.equal(answer.id, null);
  assert.equal(answer.error.code, -32700);
  await raw.connection.completion;
  assert.equal(raw.connection.errors.length, 1);
});

test('the server completion settles when the host closes the stream', async () => {
  const raw = createRawChannel(createExecutor());
  raw.send(helloFrame('h1'));
  await raw.waitFor((message) => message.id === 'h1');
  raw.end();
  const closed = await raw.connection.completion;
  assert.equal(closed.statusType, 'Closed');
  assert.equal(closed.reasonType, 'ConnectionClosed');
});

test('createRpcServer exposes connect() independently of serveExecutor', async () => {
  const toPlugin = new PassThrough();
  const fromPlugin = new PassThrough();
  const server = createRpcServer({ executor: createExecutor(), maxFrameBytes: 65536 });
  const connection = server.connect(toPlugin, fromPlugin);
  const client = createRpcClient({ readable: fromPlugin, writable: toPlugin, expectedManifest: MANIFEST });
  const session = await client.start();
  assert.equal(session.protocol, PROTOCOL);
  client.close();
  await connection.completion;
});
