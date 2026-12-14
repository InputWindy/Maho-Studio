// Synthetic fixtures for the C07 scheduler suites.
//
// Nothing here names a vendor, a model or a real tool: the fixtures exercise
// contract identity, provider snapshots, grants, gates and attempt outcomes
// only. Every run lives under the platform temporary directory, so no delivered
// file carries a machine path, and time is injected through one mutable clock.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalDigest, sha256Utf8 } from '../../../src/core/canonical.mjs';
import { computeRef } from '../../../src/core/validators.mjs';
import { createEvidenceService } from '../../../host/storage/index.mjs';
import { createRuntime } from '../../../src/runtime/index.mjs';
import { declarePolicy } from '../../../src/runtime/policy.mjs';

export const T0 = '2026-01-01T00:00:00.000Z';
export const MINUTE = 60 * 1000;

export function at(iso, milliseconds) {
  return new Date(Date.parse(iso) + milliseconds).toISOString();
}

export function createClock(startIso = T0) {
  let current = Date.parse(startIso);
  return {
    now: () => new Date(current),
    iso: () => new Date(current).toISOString(),
    advance(milliseconds) {
      current += milliseconds;
      return new Date(current).toISOString();
    },
  };
}

export function temporaryRoot(t, label = 'c07') {
  const root = mkdtempSync(join(tmpdir(), `${label}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export function assertOk(result) {
  assert.equal(result.statusType, 'Ok', `expected Ok, received ${JSON.stringify(result.diagnostics ?? result)}`);
  return result.value;
}

export function assertRejected(result, code) {
  assert.equal(result.statusType, 'Rejected', `expected Rejected with ${code}, received Ok`);
  assert.ok(result.diagnostics.length >= 1, 'a rejection must carry at least one diagnostic');
  const codes = result.diagnostics.map((diagnostic) => diagnostic.code);
  assert.ok(codes.includes(code), `expected ${code}, received ${codes.join(', ')}: ${result.diagnostics[0].message}`);
  for (const diagnostic of result.diagnostics) {
    assert.equal(diagnostic.severityType, 'Error');
  }
  return result;
}

// ---- contracts -------------------------------------------------------------

export function makeType(id, shape, storageType = 'Inline') {
  const definition = {
    id,
    version: '1.0.0',
    semantics: sha256Utf8(`type-semantics:${id}`),
    storageType,
  };
  if (storageType === 'Inline') definition.shape = shape;
  return definition;
}

export function makeOperator(id, effectType, inputs, outputs) {
  return {
    id,
    version: '1.0.0',
    semantics: sha256Utf8(`operator-semantics:${id}`),
    inputs,
    outputs,
    effectType,
  };
}

export const port = (definition, optional = false) => ({ type: computeRef(definition), optional });

export const sceneType = makeType('c07.scene', null, 'Artifact');
export const candidateType = makeType('c07.candidate', null, 'Artifact');
export const reportType = makeType('c07.report', {
  shapeType: 'Record',
  fields: { note: { shapeType: 'Text' } },
  optional: [],
});
export const checkpointType = makeType('c07.checkpoint', { shapeType: 'Text' });

export const composeOperator = makeOperator(
  'c07.compose',
  'Compute',
  { source: port(sceneType) },
  { candidate: port(candidateType) },
);
export const compileOperator = makeOperator(
  'c07.compile',
  'Compute',
  { source: port(sceneType) },
  { candidate: port(candidateType) },
);
export const finishOperator = makeOperator(
  'c07.finish',
  'Compute',
  { candidate: port(candidateType) },
  { candidate: port(candidateType) },
);
export const refineOperator = makeOperator(
  'c07.refine',
  'Compute',
  { candidate: port(candidateType) },
  { candidate: port(candidateType) },
);
export const publishOperator = makeOperator(
  'c07.publish',
  'Publish',
  { candidate: port(candidateType) },
  { report: port(reportType) },
);

export const operators = {
  compose: composeOperator,
  compile: compileOperator,
  finish: finishOperator,
  refine: refineOperator,
  publish: publishOperator,
};

export function contracts() {
  return {
    types: [sceneType, candidateType, reportType, checkpointType],
    operators: Object.values(operators),
  };
}

// ---- catalog ---------------------------------------------------------------

export function makeManifest(pluginId, offers) {
  return { pluginId, version: '1.0.0', protocols: ['studio.operator/1.0'], offers };
}

export function makeOffer(offerId, operator, features = [], extra = {}) {
  const offer = {
    offerId,
    operator: computeRef(operator),
    features: [...new Set(features)].sort(),
    repeatabilityType: 'Deterministic',
    commitType: operator.effectType === 'Publish' ? 'Conditional' : 'None',
  };
  if (operator.effectType !== 'Publish') offer.checkpoint = computeRef(checkpointType);
  return { ...offer, ...extra };
}

export function makeProvider(manifest, offerId, overrides = {}) {
  return {
    manifest: canonicalDigest(manifest),
    packageDigest: sha256Utf8(`package:${manifest.pluginId}:${offerId}:${overrides.packageSalt ?? '1'}`),
    offerId,
    environment: overrides.environment ?? sha256Utf8(`environment:${manifest.pluginId}`),
  };
}

// catalogOf([{ pluginId, offerId, operator, features }]) builds one manifest per
// plugin and one provider per offer, in a deterministic order.
export function catalogOf(entries) {
  const byPlugin = new Map();
  for (const entry of entries) {
    const list = byPlugin.get(entry.pluginId) ?? [];
    list.push(entry);
    byPlugin.set(entry.pluginId, list);
  }
  const manifests = [];
  const providers = [];
  for (const [pluginId, list] of [...byPlugin.entries()].sort((left, right) => (left[0] < right[0] ? -1 : 1))) {
    const manifest = makeManifest(pluginId, list.map((entry) => makeOffer(entry.offerId, entry.operator, entry.features ?? [])));
    manifests.push(manifest);
    for (const entry of list) {
      providers.push(makeProvider(manifest, entry.offerId, entry.provider ?? {}));
    }
  }
  return { contracts: contracts(), manifests, providers };
}

export const BASE_ENTRIES = [
  { pluginId: 'plugin.alpha', offerId: 'offer.compose', operator: composeOperator, features: [] },
  { pluginId: 'plugin.beta', offerId: 'offer.finish', operator: finishOperator, features: [] },
  { pluginId: 'plugin.gamma', offerId: 'offer.publish', operator: publishOperator, features: [] },
];

export function baseCatalog() {
  return catalogOf(BASE_ENTRIES);
}

export function compileCatalog() {
  return catalogOf([
    ...BASE_ENTRIES,
    { pluginId: 'plugin.delta', offerId: 'offer.compile', operator: compileOperator, features: [] },
  ]);
}

export function refineCatalog(packageSalt = '1') {
  return catalogOf([
    ...BASE_ENTRIES,
    { pluginId: 'plugin.epsilon', offerId: 'offer.refine', operator: refineOperator, features: [], provider: { packageSalt } },
  ]);
}

// ---- values and plans ------------------------------------------------------

export function sceneValue(seed = 'scene') {
  const text = `scene:${seed}`;
  return {
    type: computeRef(sceneType),
    storageType: 'Artifact',
    artifact: { content: sha256Utf8(text), bytes: Buffer.byteLength(text), dependencies: [] },
  };
}

export function candidateValue(seed = 'candidate') {
  const text = `candidate:${seed}`;
  return {
    type: computeRef(candidateType),
    storageType: 'Artifact',
    artifact: { content: sha256Utf8(text), bytes: Buffer.byteLength(text), dependencies: [] },
  };
}

export function reportValue(note = 'published') {
  return { type: computeRef(reportType), storageType: 'Inline', value: { note } };
}

export function checkpointValue(text = 'checkpoint') {
  return { type: computeRef(checkpointType), storageType: 'Inline', value: text };
}

export function taskOf(options) {
  const task = {
    taskId: options.taskId,
    need: { operator: computeRef(options.operator), features: [...new Set(options.features ?? [])].sort() },
    inputs: options.inputs ?? {},
    after: [...(options.after ?? [])].sort(),
    reads: [...(options.reads ?? [])].sort(),
    requires: [...(options.requires ?? [])].sort(),
    maxAttempts: options.maxAttempts ?? 2,
    timeoutMs: options.timeoutMs ?? 60 * 1000,
  };
  if (options.target !== undefined) task.target = options.target;
  return task;
}

export function planOf(tasks, budget = { attempts: 10 }) {
  return { tasks, budget };
}

export function valueBinding(value) {
  return { sourceType: 'Value', value };
}

export function outputBinding(taskId, portId) {
  return { sourceType: 'Output', taskId, port: portId };
}

// A three-node graph: two independent producers plus a consumer of the second
// one. The compile branch has no provider in baseCatalog, so it is the branch
// that stops on a capability gap.
export function branchPlan(options = {}) {
  const scene = sceneValue(options.sceneSeed ?? 'scene');
  return planOf([
    taskOf({ taskId: 'task.compile', operator: compileOperator, inputs: { source: valueBinding(scene) } }),
    taskOf({ taskId: 'task.compose', operator: composeOperator, inputs: { source: valueBinding(scene) } }),
    taskOf({
      taskId: 'task.finish',
      operator: finishOperator,
      inputs: { candidate: outputBinding('task.compose', 'candidate') },
      after: ['task.compose'],
    }),
  ]);
}

// ---- policy, grants, decisions --------------------------------------------

export function policyOf(overrides = {}) {
  return declarePolicy({
    mandatoryGates: [],
    gateSources: {},
    cost: {},
    checkpointTypes: [],
    independentReview: true,
    retryableFailures: true,
    ...overrides,
  });
}

export function grantFor(request, options = {}) {
  return {
    grantId: options.grantId ?? `grant.${request.taskId}.1`,
    runId: request.runId,
    taskId: request.taskId,
    provider: request.provider,
    subject: request.subject,
    permissions: options.permissions ?? [request.permission],
    expiresAt: options.expiresAt ?? at(T0, 30 * MINUTE),
    issuerId: options.issuerId ?? 'host.c07',
  };
}

export function decisionFor(review, options = {}) {
  const decision = {
    runId: review.runId,
    taskId: review.taskId,
    decisionId: options.decisionId ?? `decision.${review.taskId}.${review.gateId}.1`,
    gateId: review.gateId,
    subject: options.subject ?? review.subject,
    policy: review.policy,
    verdictType: options.verdictType ?? 'Approve',
    reviewerId: options.reviewerId ?? 'reviewer.c07',
    evidence: review.evidence,
  };
  if (options.replaces !== undefined) decision.replaces = options.replaces;
  return decision;
}

export function commandOf(runId, commandId, seq) {
  return { commandId, runId, expectedSeq: seq };
}

// drive(runtime, runId, options) is the host loop RUN_SEMANTICS.md describes:
// schedule until quiescent, mint a grant for every node that became ready and
// stopped only for authorization, then resume it. Capability, gate and budget
// gaps are left to the caller, which is what makes them observable.
export async function drive(runtime, runId, options = {}) {
  const maxRounds = options.maxRounds ?? 12;
  const onGrant = options.onGrant ?? (() => ({}));
  const commandPrefix = options.commandPrefix ?? 'auto';
  for (let round = 0; round < maxRounds; round += 1) {
    assertOk(await runtime.runUntilQuiescent(runId));
    const view = assertOk(await runtime.inspect(runId));
    if (view.statusType === 'Closed') return view;
    const authorizationGaps = [];
    for (const [taskId, state] of Object.entries(view.tasks)) {
      if (state !== 'Suspended') continue;
      const inspection = assertOk(await runtime.inspectGap(runId, taskId));
      if (inspection.gap !== null && inspection.gap.gapType === 'AuthorizationMissing') {
        authorizationGaps.push(taskId);
      }
    }
    if (authorizationGaps.length === 0) return view;
    for (const taskId of authorizationGaps) {
      const request = assertOk(await runtime.grantRequest(runId, taskId));
      const grant = grantFor(request, {
        grantId: `grant.${taskId}.${round + 1}`,
        ...onGrant(taskId, round, request),
      });
      const beforeBind = assertOk(await runtime.inspect(runId));
      assertOk(await runtime.bind(commandOf(runId, `${commandPrefix}-bind-${taskId}-${round}`, beforeBind.seq), grant));
      const beforeResume = assertOk(await runtime.inspect(runId));
      assertOk(await runtime.resume(commandOf(runId, `${commandPrefix}-resume-${taskId}-${round}`, beforeResume.seq), taskId));
    }
  }
  throw new Error(`the host loop did not converge within ${maxRounds} rounds`);
}

// ---- executors -------------------------------------------------------------

// createExecutors returns one stable executor per offer. `setBehaviour` decides
// what an offer answers; every call is recorded so a test can assert that a
// branch executed exactly once.
export function createExecutors() {
  const calls = new Map();
  const behaviours = new Map();
  const suspends = new Map();
  const cancels = new Map();

  function record(table, offerId) {
    const list = table.get(offerId) ?? [];
    table.set(offerId, list);
    return list;
  }

  function executorFor(offerId) {
    return Object.freeze({
      async execute(request) {
        record(calls, offerId).push(request);
        const behaviour = behaviours.get(offerId);
        if (behaviour === undefined) {
          throw new Error(`no behaviour is registered for offer ${offerId}`);
        }
        return await behaviour(request);
      },
      async suspend(request) {
        record(suspends, offerId).push(request);
        return { received: true };
      },
      async cancel(request) {
        record(cancels, offerId).push(request);
        return { received: true };
      },
    });
  }

  return {
    calls,
    suspends,
    cancels,
    setBehaviour(offerId, behaviour) {
      behaviours.set(offerId, behaviour);
    },
    count(offerId) {
      return (calls.get(offerId) ?? []).length;
    },
    requests(offerId) {
      return calls.get(offerId) ?? [];
    },
    lastRequest(offerId) {
      const list = calls.get(offerId) ?? [];
      return list.length === 0 ? null : list[list.length - 1];
    },
    suspendCount(offerId) {
      return (suspends.get(offerId) ?? []).length;
    },
    cancelCount(offerId) {
      return (cancels.get(offerId) ?? []).length;
    },
    resolveExecutor(provider) {
      return executorFor(provider.offerId);
    },
  };
}

// ---- outcomes --------------------------------------------------------------

export function producedCandidate(seed = 'out') {
  return {
    statusType: 'Produced',
    outputs: { candidate: candidateValue(seed) },
    diagnostics: [],
  };
}

export function producedReport(note = 'ok') {
  return {
    statusType: 'Produced',
    outputs: { report: reportValue(note) },
    diagnostics: [],
  };
}

export function suspendedOutcome(checkpoint, diagnostics = []) {
  const outcome = { statusType: 'Suspended', diagnostics };
  if (checkpoint !== undefined) outcome.checkpoint = checkpoint;
  return outcome;
}

export function failedOutcome(message = 'the tool refused the input') {
  return {
    statusType: 'Failed',
    diagnostics: [{ code: 'plugin.failed', severityType: 'Error', message }],
  };
}

// ---- publish coordination port --------------------------------------------

export function artifactRef(text) {
  return { content: sha256Utf8(text), bytes: Buffer.byteLength(text), dependencies: [] };
}

export function createPublisher(options = {}) {
  const counters = { prepare: 0, commit: 0, reconcile: 0, resolve: 0 };
  const resolutions = [...(Array.isArray(options.resolutions) ? options.resolutions : [])];
  const resolutionFor = typeof options.resolutions === 'function' ? options.resolutions : null;
  const state = { lastIntent: null, lastRequest: null, intents: [] };
  return {
    counters,
    state,
    async prepare(request) {
      counters.prepare += 1;
      const intent = {
        operationId: options.operationId ?? `op.${request.attempt.attemptId}`,
        attemptId: request.attempt.attemptId,
        target: request.task.target,
        request: canonicalDigest({
          operator: request.task.need.operator,
          provider: request.provider,
          inputs: request.inputs,
          target: request.task.target,
          reads: request.task.reads,
        }),
        provider: request.provider,
      };
      state.lastIntent = intent;
      state.lastRequest = request;
      state.intents.push(intent);
      return {
        statusType: 'Ok',
        value: {
          lease: {
            resourceId: request.task.target.resourceId,
            attemptId: request.attempt.attemptId,
            fence: counters.prepare,
            expiresAt: at(T0, 30 * MINUTE),
          },
          intent,
        },
      };
    },
    async commit(request) {
      counters.commit += 1;
      if (options.commit !== 'Applied') {
        return {
          statusType: 'Rejected',
          diagnostics: [{ code: 'publisher.not-configured', severityType: 'Error', message: 'this fixture does not commit' }],
        };
      }
      return {
        statusType: 'Ok',
        value: {
          operationId: request.intent.operationId,
          request: request.intent.request,
          revision: options.revision ?? '1',
          evidence: artifactRef(`proof:${request.intent.operationId}`),
        },
      };
    },
    async reconcile() {
      counters.reconcile += 1;
      const next = resolutionFor !== null
        ? resolutionFor(counters.reconcile, state)
        : (resolutions.length > 1 ? resolutions.shift() : resolutions[0]);
      if (next === undefined) {
        return {
          statusType: 'Ok',
          value: {
            statusType: 'Unknown',
            diagnostics: [{ code: 'publisher.unknown', severityType: 'Warning', message: 'no evidence yet' }],
          },
        };
      }
      return { statusType: 'Ok', value: next };
    },
    async resolve(request) {
      counters.resolve += 1;
      return { statusType: 'Ok', value: request.reconciliation };
    },
  };
}

// ---- runtime assembly ------------------------------------------------------

// openFixture(t, options) builds one evidence service and one runtime over a
// fresh temporary root. The returned `restart()` closes the stores and builds a
// second runtime over the same root, which is how the suites prove that replay
// reconstructs the run without calling a plugin.
export async function openFixture(t, options = {}) {
  const root = temporaryRoot(t, options.label ?? 'c07');
  const clock = options.clock ?? createClock(options.startIso ?? T0);
  const environmentOption = options.environment ?? sha256Utf8('environment:c07:host');
  const executors = options.executors ?? createExecutors();
  const policy = options.policy ?? policyOf();
  const publisher = options.publisher ?? null;
  const catalog = options.catalog ?? baseCatalog();

  async function assemble(overrides = {}) {
    const evidence = await createEvidenceService({ root });
    const env = overrides.environment ?? environmentOption;
    const runtime = createRuntime({
      evidence,
      actorId: overrides.actorId ?? 'host.c07',
      policy: overrides.policy ?? policy,
      catalog: overrides.catalog ?? catalog,
      allowedProviders: overrides.allowedProviders,
      probes: [],
      clock: () => clock.now(),
      environment: typeof env === 'function' ? env : () => env,
      resolveExecutor: executors.resolveExecutor,
      publisher: overrides.publisher ?? publisher,
      maxRounds: 24,
    });
    return { evidence, runtime };
  }

  const first = await assemble(options.first ?? {});
  return {
    root,
    clock,
    executors,
    policy,
    publisher,
    catalog,
    environment: environmentOption,
    evidence: first.evidence,
    runtime: first.runtime,
    assemble,
    async restart(overrides = {}) {
      await first.evidence.close();
      const next = await assemble(overrides);
      return next.runtime;
    },
  };
}
