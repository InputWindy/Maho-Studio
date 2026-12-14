// Synthetic fixtures for the C22 inference suites.
//
// Nothing here names a model, a vendor, a price or a real tool. Every operator,
// type, plugin and port is invented data, so the suites prove that the layer
// works from data alone: a new operator is injected by adding one spec and
// rebuilding the catalog, with no matching code touched.
//
// The world is deliberately rebuilt from specs on every snapshot, because a
// plugin manifest's digest covers its offers: adding an offer has to produce a
// new manifest and new provider bindings, exactly as a real registry would.

import { createServer } from 'node:http';
import { canonicalDigest, sha256Utf8 } from '../../../src/core/canonical.mjs';
import { computeRef } from '../../../src/core/validators.mjs';
import { createCapabilitySnapshot } from '../../../src/registry/index.mjs';
import { createServiceBinding, SERVICE_BINDING_SCHEMA } from '../../../host/inference/index.mjs';
import {
  makeDeclaration,
  makeManifest,
  makeOffer,
  makeOperator,
  makeProvider,
  makeType,
  port,
} from '../C04/fixtures.mjs';

export const rightHanded = () => ({ handedness: 'right', upAxis: 'Y' });

export const digestOf = (text) => sha256Utf8(text);

// ---------------------------------------------------------------------------
// World
// ---------------------------------------------------------------------------

function profilePort(typeDefinition, extra = {}) {
  return { type: computeRef(typeDefinition), ...extra };
}

export function createWorld() {
  const scene = makeType('c22.scene', null, 'Artifact');
  const candidate = makeType('c22.candidate', null, 'Artifact');
  const report = makeType('c22.report', {
    shapeType: 'Record',
    fields: { note: { shapeType: 'Text' }, count: { shapeType: 'Integer' } },
    optional: ['count'],
  });

  const compose = makeOperator(
    'c22.compose',
    'Compute',
    { source: port(scene) },
    { candidate: port(candidate) },
  );
  const publish = makeOperator(
    'c22.publish',
    'Publish',
    { source: port(candidate) },
    { receipt: port(report) },
  );
  const observe = makeOperator(
    'c22.observe',
    'Observe',
    { source: port(scene) },
    { observation: port(report) },
  );
  const finish = makeOperator(
    'c22.finish',
    'Compute',
    { source: port(candidate) },
    { receipt: port(report) },
  );
  const convertMToCm = makeOperator(
    'c22.convert-m-to-cm',
    'Compute',
    { source: port(candidate) },
    { candidate: port(candidate) },
  );
  const convertCmToM = makeOperator(
    'c22.convert-cm-to-m',
    'Compute',
    { source: port(candidate) },
    { candidate: port(candidate) },
  );
  const rogueShift = makeOperator(
    'c22.rogue-shift',
    'Compute',
    { source: port(candidate) },
    { candidate: port(candidate) },
  );
  const meshConsume = makeOperator(
    'c22.mesh-consume',
    'Observe',
    { source: port(report) },
    { observation: port(report) },
  );

  const specs = [
    {
      operator: compose,
      ports: {
        source: profilePort(scene, { unit: 'meter', conventions: rightHanded() }),
        candidate: profilePort(candidate, { unit: 'meter', conventions: rightHanded() }),
      },
      offers: [{ pluginId: 'plugin.alpha', offerId: 'offer.compose-a', features: ['feature.alpha'] }],
    },
    {
      operator: publish,
      ports: {
        source: profilePort(candidate, { unit: 'meter', conventions: rightHanded() }),
        receipt: profilePort(report),
      },
      offers: [{ pluginId: 'plugin.alpha', offerId: 'offer.publish-a', features: [] }],
    },
    {
      operator: observe,
      ports: {
        source: profilePort(scene, { unit: 'meter', conventions: rightHanded() }),
        observation: profilePort(report, { modalities: ['depth-map'] }),
      },
      offers: [{ pluginId: 'plugin.alpha', offerId: 'offer.observe-a', features: [] }],
    },
    {
      operator: finish,
      ports: {
        source: profilePort(candidate, { unit: 'centimeter', conventions: rightHanded() }),
        receipt: profilePort(report),
      },
      offers: [{ pluginId: 'plugin.beta', offerId: 'offer.finish-b', features: [] }],
    },
    {
      operator: convertMToCm,
      ports: {
        source: profilePort(candidate, { unit: 'meter', conventions: rightHanded() }),
        candidate: profilePort(candidate, { unit: 'centimeter', conventions: rightHanded() }),
      },
      offers: [{ pluginId: 'plugin.alpha', offerId: 'offer.convert-m-cm', features: [] }],
    },
    {
      operator: convertCmToM,
      ports: {
        source: profilePort(candidate, { unit: 'centimeter', conventions: rightHanded() }),
        candidate: profilePort(candidate, { unit: 'meter', conventions: rightHanded() }),
      },
      offers: [{ pluginId: 'plugin.alpha', offerId: 'offer.convert-cm-m', features: [] }],
    },
    {
      operator: rogueShift,
      ports: {
        source: profilePort(candidate, { unit: 'meter', conventions: rightHanded() }),
        candidate: profilePort(candidate, { unit: 'centimeter', conventions: rightHanded() }),
      },
      offers: [{ pluginId: 'plugin.alpha', offerId: 'offer.rogue-shift', features: [] }],
    },
    {
      operator: meshConsume,
      ports: {
        source: profilePort(report, { modalities: ['mesh'] }),
        observation: profilePort(report),
      },
      offers: [{ pluginId: 'plugin.beta', offerId: 'offer.mesh-b', features: [] }],
    },
  ];

  return {
    types: [scene, candidate, report],
    specs,
    conversions: [
      {
        conversionId: 'conversion.m-to-cm',
        from: { unit: 'meter', conventions: rightHanded() },
        to: { unit: 'centimeter', conventions: rightHanded() },
        operator: convertMToCm,
      },
      {
        conversionId: 'conversion.cm-to-m',
        from: { unit: 'centimeter', conventions: rightHanded() },
        to: { unit: 'meter', conventions: rightHanded() },
        operator: convertCmToM,
      },
    ],
    task: { maxEffectType: 'Publish', inputs: { source: { unit: 'meter', conventions: rightHanded() } } },
    packageSalt: 'one',
  };
}

export function specOf(world, operatorId) {
  return world.specs.find((spec) => spec.operator.id === operatorId) ?? null;
}

export function operatorRef(world, operatorId) {
  const spec = specOf(world, operatorId);
  if (spec === null) throw new Error(`the fixture world has no operator ${operatorId}`);
  return computeRef(spec.operator);
}

// Add one operator (with its profile ports, offer and provider) to a live
// world. Nothing else is touched: the next snapshot picks it up because the
// catalog is rebuilt from the specs.
export function injectOperator(world, spec) {
  world.specs.push(spec);
  return spec;
}

// A second-plugin consumer of the candidate port. It exists so a compatible
// edge can cross a plugin boundary: compose is offered by plugin.alpha, this
// observer by plugin.beta.
export function injectInspect(world) {
  const candidate = world.types.find((definition) => definition.id === 'c22.candidate');
  const report = world.types.find((definition) => definition.id === 'c22.report');
  const operator = makeOperator(
    'c22.inspect',
    'Observe',
    { source: port(candidate) },
    { observation: port(report) },
  );
  return injectOperator(world, {
    operator,
    ports: {
      source: { type: computeRef(candidate), unit: 'meter', conventions: rightHanded() },
      observation: { type: computeRef(report) },
    },
    offers: [{ pluginId: 'plugin.beta', offerId: 'offer.inspect-b', features: [] }],
  });
}

// A second provider of an existing operator, offered by another plugin. Used to
// prove that an expanded binding set invalidates the context the candidate was
// validated against.
export function injectSecondProvider(world, operatorId, pluginId, offerId) {
  const spec = specOf(world, operatorId);
  if (spec === null) throw new Error(`the fixture world has no operator ${operatorId}`);
  world.specs.push({
    operator: spec.operator,
    ports: spec.ports,
    offers: [{ pluginId, offerId, features: [] }],
  });
}

// Rewrite an operator's definition without changing its id or version, which is
// exactly the "same key, different contract" a snapshot comparison has to catch.
export function rewriteOperator(world, operatorId, semanticsText) {
  const spec = specOf(world, operatorId);
  if (spec === null) throw new Error(`the fixture world has no operator ${operatorId}`);
  spec.operator = makeOperator(
    spec.operator.id,
    spec.operator.effectType,
    { ...spec.operator.inputs },
    { ...spec.operator.outputs },
    { semanticsText },
  );
  return spec.operator;
}

function signatureOfPorts(ports) {
  const result = {};
  for (const [name, record] of Object.entries(ports)) {
    const signature = {};
    if (record.unit !== undefined) signature.unit = record.unit;
    if (record.conventions !== undefined) signature.conventions = { ...record.conventions };
    if (record.modalities !== undefined) signature.modalities = [...record.modalities];
    result[name] = signature;
  }
  return result;
}

// Rebuild the catalog and the authorised semantics from the specs.
export function buildWorld(world) {
  const byPlugin = new Map();
  for (const spec of world.specs) {
    for (const offer of spec.offers) {
      const list = byPlugin.get(offer.pluginId) ?? [];
      list.push({ offer: makeOffer(offer.offerId, spec.operator, offer.features), spec });
      byPlugin.set(offer.pluginId, list);
    }
  }

  const manifests = [];
  const providers = [];
  const declarations = [];
  const providersByOperator = new Map();
  for (const pluginId of [...byPlugin.keys()].sort()) {
    const entries = byPlugin.get(pluginId);
    const manifest = makeManifest(
      pluginId,
      entries.map((entry) => entry.offer),
    );
    manifests.push(manifest);
    for (const entry of entries) {
      const provider = makeProvider(manifest, entry.offer.offerId, {
        packageDigest: sha256Utf8(`package:${pluginId}:${entry.offer.offerId}:${world.packageSalt}`),
        environment: sha256Utf8(`environment:${pluginId}`),
      });
      providers.push(provider);
      declarations.push(
        makeDeclaration(provider, entry.spec.operator, { ports: signatureOfPorts(entry.spec.ports) }),
      );
      const key = `${entry.spec.operator.id}@${entry.spec.operator.version}`;
      const list = providersByOperator.get(key) ?? [];
      list.push(provider);
      providersByOperator.set(key, list);
    }
  }

  const profile = {
    profileId: 'profile.c22',
    version: '1.0.0',
    operators: Object.fromEntries(
      world.specs.map((spec) => [
        `${spec.operator.id}@${spec.operator.version}`,
        { semantics: spec.operator.semantics, ports: spec.ports },
      ]),
    ),
    conversions: world.conversions.map((conversion) => ({
      conversionId: conversion.conversionId,
      from: conversion.from,
      to: conversion.to,
      operator: computeRef(conversion.operator),
    })),
  };

  return {
    catalog: {
      contracts: {
        types: world.types,
        operators: world.specs.map((spec) => spec.operator),
      },
      manifests,
      providers,
    },
    semantics: { profile, task: world.task, declarations },
    providersByOperator,
  };
}

export function snapshotOf(world, options = {}) {
  const built = buildWorld(world);
  const catalog = options.permute
    ? {
        contracts: built.catalog.contracts,
        manifests: [...built.catalog.manifests].reverse(),
        providers: [...built.catalog.providers].reverse(),
      }
    : built.catalog;
  const allowed =
    options.allowed === undefined
      ? catalog.providers
      : catalog.providers.filter((provider) => options.allowed.includes(provider.offerId));
  const snapshot = createCapabilitySnapshot(catalog, {
    allowed,
    semantics: built.semantics,
    viewType: options.viewType ?? 'Public',
  });
  return { snapshot, catalog, providersByOperator: built.providersByOperator };
}

// A snapshot whose authorised bindings all live in one plugin. Used only to
// prove that the digest really changes when the authorised set changes.
export function snapshotWithout(world, offerIds) {
  const built = buildWorld(world);
  return createCapabilitySnapshot(built.catalog, {
    allowed: built.catalog.providers.filter((provider) => !offerIds.includes(provider.offerId)),
    semantics: built.semantics,
  });
}

// ---------------------------------------------------------------------------
// Plans and authority
// ---------------------------------------------------------------------------

export function artifactValue(typeDefinition, seed = 'a') {
  return {
    type: computeRef(typeDefinition),
    storageType: 'Artifact',
    artifact: { content: sha256Utf8(`artifact:${seed}`), bytes: 1, dependencies: [] },
  };
}

export function inputValue(typeDefinition, seed = 'a') {
  return { sourceType: 'Value', value: artifactValue(typeDefinition, seed) };
}

export function outputBinding(taskId, portName) {
  return { sourceType: 'Output', taskId, port: portName };
}

export function basePlan(world) {
  const scene = world.types.find((definition) => definition.id === 'c22.scene');
  return {
    tasks: [
      {
        taskId: 'a-compose',
        need: { operator: operatorRef(world, 'c22.compose'), features: ['feature.alpha'] },
        inputs: { source: inputValue(scene, 'scene') },
        after: [],
        reads: [],
        requires: [],
        maxAttempts: 1,
        timeoutMs: 1000,
      },
      {
        taskId: 'b-publish',
        need: { operator: operatorRef(world, 'c22.publish'), features: [] },
        inputs: { source: outputBinding('a-compose', 'candidate') },
        after: ['a-compose'],
        reads: [],
        requires: [],
        maxAttempts: 1,
        timeoutMs: 1000,
        target: { resourceId: 'resource.draft', expectedRevision: null },
      },
    ],
    budget: { budgetUnits: 10, wallMs: 60000 },
  };
}

export function baseAuthorization(overrides = {}) {
  return {
    permissions: ['ReadInput', 'PublishTarget'],
    writeSetRoots: ['staging'],
    publishTargets: ['resource.draft'],
    maxEffectType: 'Publish',
    ...overrides,
  };
}

export const transportPayload = Object.freeze({
  protocolVersion: 'studio.operator/1.0',
  context: 'fixture',
  operators: ['c22.compose', 'c22.publish'],
});

// ---------------------------------------------------------------------------
// Loopback service
// ---------------------------------------------------------------------------

export function makeBinding(port, overrides = {}) {
  return createServiceBinding({
    bindingSchema: SERVICE_BINDING_SCHEMA,
    bindingId: 'service.local.inference',
    bindingType: 'LoopbackService',
    host: '127.0.0.1',
    port,
    serviceVersion: '1.2.0',
    modelVersion: 'model.local.1',
    modelDigest: sha256Utf8('model.local.1'),
    verifiedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });
}

export function envelopeFor(binding, candidate, usage) {
  const envelope = {
    serviceVersion: binding.serviceVersion,
    modelVersion: binding.modelVersion,
    modelDigest: binding.modelDigest,
    candidate,
  };
  if (usage !== undefined) envelope.usage = usage;
  return envelope;
}

// A real node:http server on 127.0.0.1:0. The handler receives the raw request
// text and two reply helpers; it can also deliberately stay silent.
export async function startInferenceServer(handler) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      requests.push(text);
      handler({
        text,
        requests,
        send(status, body) {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(body);
        },
        sendJson(value) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(value));
        },
        sendText(value) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(value);
        },
      });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    port: address.port,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// A deterministic clock so a receipt can be compared exactly.
export function fixedClock(iso = '2026-01-02T03:04:05.000Z') {
  return () => new Date(iso);
}

export { canonicalDigest, computeRef };
