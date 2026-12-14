// C07 - negative case 2.
//
// A checkpoint is not a portable "continue anyway" token. Resume re-tests the
// five conditions the checkpoint was taken under - contract, provider, inputs,
// host environment and checkpoint type - and refuses to continue when any of
// them drifted. The stale checkpoint is discarded with evidence, the node is
// recomputed from scratch, and the old attempt keeps its receipt.

import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256Utf8 } from '../../../src/core/canonical.mjs';
import {
  assertOk,
  candidateValue,
  checkpointValue,
  commandOf,
  createExecutors,
  drive,
  grantFor,
  openFixture,
  planOf,
  policyOf,
  producedCandidate,
  refineCatalog,
  refineOperator,
  suspendedOutcome,
  taskOf,
  valueBinding,
} from './fixtures.mjs';

const CHECKPOINT = checkpointValue('checkpoint.resume-case');

async function suspendWithCheckpoint(t, options = {}) {
  const executors = createExecutors();
  let calls = 0;
  executors.setBehaviour('offer.refine', () => {
    calls += 1;
    if (calls === 1) return suspendedOutcome(CHECKPOINT, []);
    return producedCandidate('recomputed');
  });
  const fixture = await openFixture(t, {
    executors,
    catalog: options.catalog ?? refineCatalog(),
    policy: options.policy ?? policyOf(),
    environment: options.environment,
    label: options.label ?? 'c07-incompatible',
  });
  const runtime = fixture.runtime;
  const plan = planOf([
    taskOf({
      taskId: 'task.refine',
      operator: refineOperator,
      inputs: { candidate: valueBinding(candidateValue('seed')) },
      maxAttempts: 3,
    }),
  ]);
  const opened = assertOk(await runtime.open(options.commandId ?? 'cmd.open.incompatible', plan, fixture.policy.digest));
  const request = assertOk(await runtime.grantRequest(opened.runId, 'task.refine'));
  const beforeBind = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.first', beforeBind.seq),
    grantFor(request, { grantId: 'grant.refine.first' }),
  ));
  const run = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(run.view.tasks['task.refine'], 'Suspended');
  const inspection = assertOk(await runtime.inspectGap(opened.runId, 'task.refine'));
  assert.ok(inspection.checkpoint !== null, 'the first attempt produced a resumable checkpoint');
  return { fixture, runtime, runId: opened.runId, plan, inspection };
}

async function resumeAndRecompute(fixture, runtime, runId) {
  const request = assertOk(await runtime.grantRequest(runId, 'task.refine'));
  const beforeBind = assertOk(await runtime.inspect(runId));
  assertOk(await runtime.bind(
    commandOf(runId, 'cmd.bind.second', beforeBind.seq),
    grantFor(request, { grantId: 'grant.refine.second' }),
  ));
  const beforeResume = assertOk(await runtime.inspect(runId));
  const resumed = assertOk(await runtime.resume(
    commandOf(runId, 'cmd.resume.second', beforeResume.seq),
    'task.refine',
  ));
  assert.equal(resumed.tasks['task.refine'], 'Pending');
  const final = await drive(runtime, runId);
  assert.equal(final.tasks['task.refine'], 'Succeeded');
  return fixture.executors.requests('offer.refine')[1];
}

test('an environment drift refuses to continue the old checkpoint', async (t) => {
  let environment = sha256Utf8('environment:c07:before');
  const { fixture, runtime, runId, inspection } = await suspendWithCheckpoint(t, {
    environment: () => environment,
    label: 'c07-env-drift',
  });

  environment = sha256Utf8('environment:c07:after');

  const request = assertOk(await runtime.grantRequest(runId, 'task.refine'));
  const beforeBind = assertOk(await runtime.inspect(runId));
  assertOk(await runtime.bind(
    commandOf(runId, 'cmd.bind.second', beforeBind.seq),
    grantFor(request, { grantId: 'grant.refine.second' }),
  ));
  const beforeResume = assertOk(await runtime.inspect(runId));
  assertOk(await runtime.resume(commandOf(runId, 'cmd.resume.second', beforeResume.seq), 'task.refine'));

  const afterResume = assertOk(await runtime.inspectGap(runId, 'task.refine'));
  assert.equal(afterResume.checkpoint, null, 'the drifted checkpoint is dropped, not reused');
  assert.ok(
    afterResume.diagnostics.some((diagnostic) => diagnostic.code === 'runtime.checkpoint-incompatible'),
    'the discard names the incompatibility',
  );
  assert.notEqual(
    inspection.checkpoint.components.environment,
    sha256Utf8('environment:c07:after'),
    'the recorded fingerprint pinned the original environment',
  );

  const final = await drive(runtime, runId);
  assert.equal(final.tasks['task.refine'], 'Succeeded');
  const second = fixture.executors.requests('offer.refine')[1];
  assert.equal(second.invocation.checkpoint, undefined, 'the recomputation starts without the old checkpoint');
  assert.equal(fixture.executors.count('offer.refine'), 2);
});

test('a checkpoint type the policy does not allow cannot be resumed', async (t) => {
  const { fixture, runtime, runId } = await suspendWithCheckpoint(t, {
    policy: policyOf({ checkpointTypes: ['c07.not-resumable'] }),
    label: 'c07-checkpoint-type',
  });
  const request = assertOk(await runtime.grantRequest(runId, 'task.refine'));
  const beforeBind = assertOk(await runtime.inspect(runId));
  assertOk(await runtime.bind(
    commandOf(runId, 'cmd.bind.second', beforeBind.seq),
    grantFor(request, { grantId: 'grant.refine.second' }),
  ));
  const beforeResume = assertOk(await runtime.inspect(runId));
  assertOk(await runtime.resume(commandOf(runId, 'cmd.resume.second', beforeResume.seq), 'task.refine'));
  const inspection = assertOk(await runtime.inspectGap(runId, 'task.refine'));
  assert.equal(inspection.checkpoint, null);
  assert.ok(inspection.diagnostics.some((diagnostic) => diagnostic.code === 'runtime.checkpoint-type'));
  const final = await drive(runtime, runId);
  assert.equal(final.tasks['task.refine'], 'Succeeded');
  assert.equal(fixture.executors.requests('offer.refine')[1].invocation.checkpoint, undefined);
});

test('a replaced provider binding refuses to continue the old checkpoint', async (t) => {
  const { fixture, runtime, runId, inspection } = await suspendWithCheckpoint(t, {
    catalog: refineCatalog('1'),
    label: 'c07-provider-drift',
  });
  const replaced = runtime.setCatalog({ catalog: refineCatalog('2') });
  assert.ok(replaced.providers >= 4);

  const request = assertOk(await runtime.grantRequest(runId, 'task.refine'));
  assert.notEqual(request.provider.packageDigest, inspection.checkpoint.components.provider);
  const beforeBind = assertOk(await runtime.inspect(runId));
  assertOk(await runtime.bind(
    commandOf(runId, 'cmd.bind.second', beforeBind.seq),
    grantFor(request, { grantId: 'grant.refine.second' }),
  ));
  const beforeResume = assertOk(await runtime.inspect(runId));
  assertOk(await runtime.resume(commandOf(runId, 'cmd.resume.second', beforeResume.seq), 'task.refine'));

  const afterResume = assertOk(await runtime.inspectGap(runId, 'task.refine'));
  assert.equal(afterResume.checkpoint, null);
  assert.ok(afterResume.diagnostics.some((diagnostic) => diagnostic.code === 'runtime.checkpoint-incompatible'));

  const final = await drive(runtime, runId);
  assert.equal(final.tasks['task.refine'], 'Succeeded', 'a satisfied requirement may be recomputed from scratch');
  const second = fixture.executors.requests('offer.refine')[1];
  assert.equal(second.invocation.checkpoint, undefined);
  assert.equal(second.invocation.provider.packageDigest, request.provider.packageDigest);
});
