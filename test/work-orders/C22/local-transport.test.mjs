import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { canonicalize } from '../../../src/core/canonical.mjs';
import {
  InferenceError,
  createLocalTransport,
  createServiceBinding,
} from '../../../host/inference/index.mjs';
import {
  digestOf,
  fixedClock,
  makeBinding,
  startInferenceServer,
  transportPayload,
} from './fixtures.mjs';

const CANDIDATE = { tasks: [{ taskId: 'a-compose' }], budget: { budgetUnits: 1 } };
const VERSION_FIELDS = Object.freeze({
  serviceVersion: '1.2.0',
  modelVersion: 'model.local.1',
  modelDigest: digestOf('model.local.1'),
});

function responseEnvelope(candidate, usage) {
  const envelope = { ...VERSION_FIELDS, candidate };
  if (usage !== undefined) envelope.usage = usage;
  return envelope;
}

async function withServer(handler, run) {
  const server = await startInferenceServer(handler);
  try {
    return await run(server);
  } finally {
    await server.close();
  }
}

function transportFor(server, overrides = {}) {
  const binding = overrides.serviceBinding ?? makeBinding(server.port);
  return createLocalTransport({
    endpoint: `http://127.0.0.1:${server.port}/infer`,
    allowedPorts: [server.port],
    serviceBinding: binding,
    clock: fixedClock(),
    ...overrides,
  });
}

test('a loopback call returns the candidate verbatim with measured usage and a version receipt', async () => {
  await withServer(
    ({ sendJson }) =>
      sendJson(responseEnvelope(CANDIDATE, { promptTokens: 12, completionTokens: 34, durationMs: 5 })),
    async (server) => {
      const binding = makeBinding(server.port);
      const transport = transportFor(server, { serviceBinding: binding });
      const receipt = await transport.request(transportPayload, { timeoutMs: 2000 });

      assert.equal(receipt.responseStatusType, 'Ok');
      assert.deepEqual(receipt.rawCandidate, CANDIDATE);
      assert.equal(Object.isFrozen(receipt.rawCandidate), true);
      assert.equal(receipt.usage.usageType, 'Measured');
      assert.equal(receipt.usage.promptTokens, 12);
      assert.equal(receipt.usage.completionTokens, 34);
      assert.equal(receipt.usage.totalTokens, 46);
      assert.equal(receipt.usage.serviceDurationMs, 5);
      assert.deepEqual(receipt.usage.missingFields, []);
      assert.deepEqual(receipt.versionReceipt, {
        bindingId: binding.bindingId,
        bindingDigest: binding.bindingDigest,
        serviceVersion: binding.serviceVersion,
        modelVersion: binding.modelVersion,
        modelDigest: binding.modelDigest,
      });
      assert.equal(receipt.receivedAt, '2026-01-02T03:04:05.000Z');
      assert.equal(receipt.endpoint.host, '127.0.0.1');
      assert.equal(receipt.toolExecutionCount, 0);
      assert.equal(Object.isFrozen(receipt), true);
    },
  );
});

test('the bytes on the wire are the canonical form the sent-context digest covers', async () => {
  await withServer(
    ({ sendJson }) => sendJson(responseEnvelope(CANDIDATE)),
    async (server) => {
      const transport = transportFor(server);
      await transport.request(transportPayload, { timeoutMs: 2000 });
      assert.equal(server.requests.length, 1);
      assert.equal(server.requests[0], canonicalize(transportPayload));
    },
  );
});

test('a missing usage block is Unknown, never zero', async () => {
  await withServer(
    ({ sendJson }) => sendJson(responseEnvelope(CANDIDATE)),
    async (server) => {
      const transport = transportFor(server);
      const receipt = await transport.request(transportPayload, { timeoutMs: 2000 });
      assert.equal(receipt.usage.usageType, 'Unknown');
      assert.equal(receipt.usage.promptTokens, null);
      assert.equal(receipt.usage.completionTokens, null);
      assert.equal(receipt.usage.totalTokens, null);
      assert.equal(receipt.usage.serviceDurationMs, null);
      assert.deepEqual(receipt.usage.missingFields, ['completionTokens', 'durationMs', 'promptTokens']);
      // The client-side duration is measured, so it is a number; it is never
      // borrowed from the service and never invented for a missing count.
      assert.equal(typeof receipt.usage.durationMs, 'number');
    },
  );
});

test('a partially reported usage block keeps the missing fields null', async () => {
  await withServer(
    ({ sendJson }) => sendJson(responseEnvelope(CANDIDATE, { promptTokens: 7 })),
    async (server) => {
      const transport = transportFor(server);
      const receipt = await transport.request(transportPayload, { timeoutMs: 2000 });
      assert.equal(receipt.usage.usageType, 'Partial');
      assert.equal(receipt.usage.promptTokens, 7);
      assert.equal(receipt.usage.completionTokens, null);
      assert.equal(receipt.usage.totalTokens, null);
      assert.deepEqual(receipt.usage.missingFields, ['completionTokens', 'durationMs']);
    },
  );
});

test('an empty body, non-JSON and an empty candidate are all refused as malformed', async () => {
  const cases = [
    { label: 'empty body', body: '' },
    { label: 'blank body', body: '   \n  ' },
    { label: 'non-JSON', body: 'definitely not json' },
    { label: 'null candidate', body: JSON.stringify(responseEnvelope(null)) },
    { label: 'empty candidate object', body: JSON.stringify(responseEnvelope({})) },
    { label: 'blank string candidate', body: JSON.stringify(responseEnvelope('   ')) },
    {
      label: 'envelope without a candidate',
      body: JSON.stringify(VERSION_FIELDS),
    },
    {
      label: 'envelope with an unknown field',
      body: JSON.stringify({ ...responseEnvelope(CANDIDATE), extra: true }),
    },
  ];
  for (const entry of cases) {
    await withServer(
      ({ sendText }) => sendText(entry.body),
      async (server) => {
        const transport = transportFor(server);
        await assert.rejects(
          () => transport.request(transportPayload, { timeoutMs: 2000 }),
          (error) => {
            assert.equal(error instanceof InferenceError, true, `${entry.label} must raise InferenceError`);
            assert.equal(error.code, 'EmptyOrMalformedResponse', entry.label);
            return true;
          },
          entry.label,
        );
      },
    );
  }
});

test('a non-200 answer is refused as malformed', async () => {
  await withServer(
    ({ send }) => send(500, '{"error":"boom"}'),
    async (server) => {
      const transport = transportFor(server);
      await assert.rejects(
        () => transport.request(transportPayload, { timeoutMs: 2000 }),
        (error) => {
          assert.equal(error.code, 'EmptyOrMalformedResponse');
          assert.equal(error.detail.reasonType, 'HttpStatus');
          assert.equal(error.detail.statusCode, 500);
          return true;
        },
      );
    },
  );
});

test('a slow service hits the strict timeout', async () => {
  await withServer(
    () => {},
    async (server) => {
      const transport = transportFor(server);
      const started = Date.now();
      await assert.rejects(
        () => transport.request(transportPayload, { timeoutMs: 60 }),
        (error) => {
          assert.equal(error.code, 'InferenceTimeout');
          assert.equal(error.detail.timeoutMs, 60);
          return true;
        },
      );
      assert.ok(Date.now() - started < 2000, 'a timeout must settle promptly');
    },
  );
});

test('an AbortSignal cancels an in-flight call', async () => {
  await withServer(
    () => {},
    async (server) => {
      const transport = transportFor(server);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      await assert.rejects(
        () => transport.request(transportPayload, { timeoutMs: 5000, signal: controller.signal }),
        (error) => {
          assert.equal(error.code, 'InferenceAborted');
          assert.equal(error.detail.reasonType, 'Aborted');
          return true;
        },
      );
    },
  );
});

test('an already aborted signal never opens a request', async () => {
  const controller = new AbortController();
  controller.abort();
  const transport = createLocalTransport({
    endpoint: { host: '127.0.0.1', port: 1, path: '/infer' },
    allowedPorts: [1],
    serviceBinding: makeBinding(1),
  });
  await assert.rejects(
    () => transport.request(transportPayload, { timeoutMs: 1000, signal: controller.signal }),
    (error) => {
      assert.equal(error.code, 'InferenceAborted');
      assert.equal(error.detail.reasonType, 'AlreadyAborted');
      return true;
    },
  );
});

test('a response above the byte ceiling is refused', async () => {
  await withServer(
    ({ sendText }) =>
      sendText(JSON.stringify(responseEnvelope({ tasks: [], blob: 'x'.repeat(4096) }))),
    async (server) => {
      const transport = transportFor(server);
      await assert.rejects(
        () => transport.request(transportPayload, { timeoutMs: 2000, maxResponseBytes: 512 }),
        (error) => {
          assert.equal(error.code, 'InferenceResponseTooLarge');
          assert.equal(error.detail.maxResponseBytes, 512);
          return true;
        },
      );
    },
  );
});

test('a remote endpoint is refused before any socket is opened', () => {
  for (const endpoint of [
    'http://example.com/infer',
    'http://192.0.2.10:8080/infer',
    'http://localhost.example.com:8080/infer',
  ]) {
    assert.throws(
      () =>
        createLocalTransport({
          endpoint,
          allowedPorts: [80, 8080],
          serviceBinding: makeBinding(8080),
        }),
      (error) => {
        assert.equal(error.code, 'RemoteEndpointForbidden', endpoint);
        assert.equal(error.detail.reasonType, 'HostNotLoopback');
        return true;
      },
      endpoint,
    );
  }
});

test('a loopback endpoint is only reachable over plain http', () => {
  assert.throws(
    () =>
      createLocalTransport({
        endpoint: 'https://127.0.0.1:8443/infer',
        allowedPorts: [8443],
        serviceBinding: makeBinding(8443),
      }),
    (error) => {
      assert.equal(error.code, 'RemoteEndpointForbidden');
      assert.equal(error.detail.reasonType, 'SchemeForbidden');
      return true;
    },
  );
});

test('an unauthorised loopback port is refused', () => {
  assert.throws(
    () =>
      createLocalTransport({
        endpoint: { host: '127.0.0.1', port: 8081, path: '/infer' },
        allowedPorts: [8080],
        serviceBinding: makeBinding(8081),
      }),
    (error) => {
      assert.equal(error.code, 'LocalPortNotAuthorized');
      assert.deepEqual(error.detail.allowedPorts, [8080]);
      return true;
    },
  );
});

test('an edited or mis-bound service binding is refused', () => {
  const binding = makeBinding(8080);
  assert.throws(
    () =>
      createLocalTransport({
        endpoint: { host: '127.0.0.1', port: 8080, path: '/infer' },
        allowedPorts: [8080],
        serviceBinding: { ...binding, modelVersion: 'model.local.2' },
      }),
    (error) => {
      assert.equal(error.code, 'ServiceBindingUnverified');
      assert.equal(error.detail.reasonType, 'BindingDigestMismatch');
      return true;
    },
  );

  const elsewhere = makeBinding(8090);
  assert.throws(
    () =>
      createLocalTransport({
        endpoint: { host: '127.0.0.1', port: 8080, path: '/infer' },
        allowedPorts: [8080, 8090],
        serviceBinding: elsewhere,
      }),
    (error) => {
      assert.equal(error.code, 'ServiceBindingUnverified');
      assert.equal(error.detail.reasonType, 'EndpointMismatch');
      return true;
    },
  );

  assert.throws(
    () =>
      createServiceBinding({
        bindingSchema: 'maho.local-service-binding/1',
        bindingId: 'service.local.inference',
        bindingType: 'LoopbackService',
        host: '127.0.0.1',
        port: 8080,
        serviceVersion: '1.2.0',
        modelVersion: 'model.local.1',
        modelDigest: 'not-a-digest',
        verifiedAt: '2026-01-01T00:00:00.000Z',
      }),
    (error) => {
      assert.equal(error.code, 'ServiceBindingUnverified');
      return true;
    },
  );
});

test('the answering service must report the identity of the verified binding', async () => {
  await withServer(
    ({ sendJson }) =>
      sendJson({ ...VERSION_FIELDS, serviceVersion: '9.9.9', candidate: CANDIDATE }),
    async (server) => {
      const transport = transportFor(server);
      await assert.rejects(
        () => transport.request(transportPayload, { timeoutMs: 2000 }),
        (error) => {
          assert.equal(error.code, 'ServiceVersionMismatch');
          assert.equal(error.detail.reasonType, 'ServiceVersion');
          return true;
        },
      );
    },
  );
});

test('an endpoint must name an explicit port', () => {
  assert.throws(
    () =>
      createLocalTransport({
        endpoint: 'http://127.0.0.1/infer',
        allowedPorts: [80],
        serviceBinding: makeBinding(80),
      }),
    (error) => {
      assert.equal(error.code, 'LocalEndpointInvalid');
      return true;
    },
  );
});

test('IPv6 loopback is accepted', async () => {
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(responseEnvelope(CANDIDATE)));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '::1', resolve);
  });
  try {
    const port = server.address().port;
    const binding = createServiceBinding({
      bindingSchema: 'maho.local-service-binding/1',
      bindingId: 'service.local.inference',
      bindingType: 'LoopbackService',
      host: '[::1]',
      port,
      serviceVersion: '1.2.0',
      modelVersion: 'model.local.1',
      modelDigest: digestOf('model.local.1'),
      verifiedAt: '2026-01-01T00:00:00.000Z',
    });
    const transport = createLocalTransport({
      endpoint: `http://[::1]:${port}/infer`,
      allowedPorts: [port],
      serviceBinding: binding,
    });
    const receipt = await transport.request(transportPayload, { timeoutMs: 2000 });
    assert.equal(receipt.responseStatusType, 'Ok');
    assert.equal(receipt.endpoint.host, '[::1]');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the transport exposes no execution surface', async () => {
  await withServer(
    ({ sendJson }) => sendJson(responseEnvelope(CANDIDATE)),
    async (server) => {
      const transport = transportFor(server);
      for (const forbidden of ['execute', 'run', 'dispatch', 'invoke', 'spawn']) {
        assert.equal(typeof transport[forbidden], 'undefined', forbidden);
      }
      const description = transport.describe();
      assert.equal(description.toolExecutionCount, 0);
      assert.equal(description.transportType, 'LoopbackHttp');
      assert.deepEqual(description.endpoint, { host: '127.0.0.1', port: server.port, path: '/infer' });
    },
  );
});

test('a request without a timeout is refused', async () => {
  await withServer(
    ({ sendJson }) => sendJson(responseEnvelope(CANDIDATE)),
    async (server) => {
      const transport = transportFor(server);
      await assert.rejects(
        () => transport.request(transportPayload, {}),
        (error) => {
          assert.equal(error.code, 'inference.argument');
          return true;
        },
      );
    },
  );
});
