// C07 - positive case 1.
//
// Two independent branches: the compile branch has no provider in the first
// snapshot and stops on a structured capability gap, while the compose branch
// and its consumer finish normally. The runtime is then thrown away, rebuilt
// over the same journal, given a provider snapshot that now contains the missing
// capability, and only the blocked branch is resumed. The completed branches stay
// Succeeded with exactly one execution, and replay never calls a plugin.

import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalDigest } from '../../../src/core/canonical.mjs';
import { computeRef } from '../../../src/core/validators.mjs';
import { gapMaterial } from '../../../src/runtime/gaps.mjs';
import {
  artifactRef,
  assertOk,
  assertRejected,
  branchPlan,
  commandOf,
  compileCatalog,
  compileOperator,
  composeOperator,
  createExecutors,
  drive,
  grantFor,
  openFixture,
  planOf,
  producedCandidate,
  sceneValue,
  taskOf,
  valueBinding,
} from './fixtures.mjs';

test('a capability gap stops one branch while the independent branch completes, and restart resumes only the blocked one', async (t) => {
  const executors = createExecutors();
  executors.setBehaviour('offer.compose', () => producedCandidate('compose-out'));
  executors.setBehaviour('offer.finish', () => producedCandidate('finish-out'));
  executors.setBehaviour('offer.compile', () => producedCandidate('compile-out'));

  const fixture = await openFixture(t, { executors, label: 'c07-gap' });
  const runtime = fixture.runtime;
  const plan = branchPlan();
  const opened = assertOk(await runtime.open('cmd.open.branches', plan, fixture.policy.digest));

  const view = await drive(runtime, opened.runId);
  assert.equal(view.tasks['task.compile'], 'Suspended', 'the branch without a provider is suspended');
  assert.equal(view.tasks['task.compose'], 'Succeeded', 'the independent branch still completes');
  assert.equal(view.tasks['task.finish'], 'Succeeded', 'and so does its consumer');
  assert.equal(executors.count('offer.compile'), 0, 'a node stopped before dispatch creates no attempt');
  assert.equal(executors.count('offer.compose'), 1);
  assert.equal(executors.count('offer.finish'), 1);

  const inspection = assertOk(await runtime.inspectGap(opened.runId, 'task.compile'));
  assert.equal(inspection.attempts.length, 0, 'a suspended-before-dispatch node has no attempt record');
  const gap = inspection.gap;
  assert.equal(gap.gapType, 'CapabilityMissing');
  assert.deepEqual(gap.need, plan.tasks[0].need, 'the original need is retained verbatim');
  assert.match(gap.inputs, /^sha256:[0-9a-f]{64}$/, 'the resolved input digest is recorded');
  assert.ok(gap.diagnostics.length >= 1);
  assert.equal(gap.diagnostics[0].code, 'runtime.provider-unavailable');
  assert.equal(gap.reproduction.taskId, 'task.compile');
  assert.equal(gap.reproduction.planRevision, 1);
  assert.ok(gap.reproduction.resolvedInputsDigest.startsWith('sha256:'));
  assert.deepEqual(gap.reproduction.task, plan.tasks[0]);
  assert.deepEqual(gap.expectedSemantics.operator, plan.tasks[0].need.operator);
  assert.equal(gap.expectedSemantics.effectType, 'Compute');
  assert.equal(gap.resumeCondition.conditionType, 'CapabilityAvailable');
  assert.equal(
    gap.acceptance.content,
    canonicalDigest(gapMaterial(gap)),
    'the acceptance artifact addresses the canonical gap material itself',
  );
  assert.ok(gap.acceptance.bytes > 0);
  assert.deepEqual(gap.acceptance.dependencies, []);

  const seqBeforeRestart = assertOk(await runtime.inspect(opened.runId)).seq;

  const restarted = await fixture.restart();
  const recovered = await restarted.recoverFromStore();
  assert.deepEqual(recovered, [opened.runId], 'the journal replays exactly one run');
  const replayed = assertOk(await restarted.inspect(opened.runId));
  assert.equal(replayed.seq, seqBeforeRestart, 'replay reconstructs the same sequence position');
  assert.deepEqual(replayed.tasks, view.tasks, 'replay reconstructs every node state');
  assert.equal(executors.count('offer.compile'), 0, 'replay never calls a plugin');

  const snapshot = restarted.setCatalog({ catalog: compileCatalog() });
  assert.ok(snapshot.providers >= 4, 'the approved provider snapshot now contains the missing capability');

  const request = assertOk(await restarted.grantRequest(opened.runId, 'task.compile'));
  assert.equal(request.provider.offerId, 'offer.compile');
  const beforeBind = assertOk(await restarted.inspect(opened.runId));
  assertOk(await restarted.bind(
    commandOf(opened.runId, 'cmd.bind.compile', beforeBind.seq),
    grantFor(request, { grantId: 'grant.compile.1' }),
  ));
  const beforeResume = assertOk(await restarted.inspect(opened.runId));
  const resumed = assertOk(await restarted.resume(
    commandOf(opened.runId, 'cmd.resume.compile', beforeResume.seq),
    'task.compile',
  ));
  assert.equal(resumed.tasks['task.compile'], 'Pending', 'resume wakes the node without dispatching it');

  const after = await drive(restarted, opened.runId);
  assert.equal(after.tasks['task.compile'], 'Succeeded');
  assert.equal(executors.count('offer.compile'), 1, 'only the blocked branch executed after the resume');
  assert.equal(executors.count('offer.compose'), 1, 'the completed branch was never executed again');
  assert.equal(executors.count('offer.finish'), 1, 'its consumer was never executed again');
  assert.equal(executors.requests('offer.compose').length, 1);

  const compile = assertOk(await restarted.inspectGap(opened.runId, 'task.compile'));
  assert.equal(compile.gap, null, 'a successful node carries no gap');
  assert.equal(compile.attempts.length, 1);

  const compose = assertOk(await restarted.inspectGap(opened.runId, 'task.compose'));
  assert.equal(compose.attempts.length, 1, 'the completed branch still has exactly one attempt');
});

test('a gap declared by a plugin keeps its own need and blocks resume until that need is available', async (t) => {
  const executors = createExecutors();
  let calls = 0;
  executors.setBehaviour('offer.compose', () => {
    calls += 1;
    if (calls === 1) {
      return {
        statusType: 'Suspended',
        diagnostics: [{ code: 'plugin.missing-capability', severityType: 'Error', message: 'this work needs the compile capability' }],
        gap: {
          need: { operator: computeRef(compileOperator), features: [] },
          acceptance: artifactRef('declared-gap-acceptance'),
        },
      };
    }
    return producedCandidate('compose-out');
  });
  const fixture = await openFixture(t, { executors, label: 'c07-declared-gap' });
  const runtime = fixture.runtime;

  const plan = planOf([
    taskOf({
      taskId: 'task.compose',
      operator: composeOperator,
      inputs: { source: valueBinding(sceneValue()) },
    }),
  ]);
  const opened = assertOk(await runtime.open('cmd.open.declared', plan, fixture.policy.digest));
  const request = assertOk(await runtime.grantRequest(opened.runId, 'task.compose'));
  const beforeBind = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.declared', beforeBind.seq),
    grantFor(request, { grantId: 'grant.compose.declared' }),
  ));
  const run = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(run.view.tasks['task.compose'], 'Suspended');
  const inspection = assertOk(await runtime.inspectGap(opened.runId, 'task.compose'));
  assert.equal(inspection.gap.gapType, 'CapabilityMissing');
  assert.deepEqual(inspection.gap.resumeCondition.need.operator, computeRef(compileOperator));
  assert.deepEqual(inspection.gap.resumeCondition.acceptance, artifactRef('declared-gap-acceptance'));

  const request2 = assertOk(await runtime.grantRequest(opened.runId, 'task.compose'));
  const beforeBind2 = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.bind(
    commandOf(opened.runId, 'cmd.bind.declared.2', beforeBind2.seq),
    grantFor(request2, { grantId: 'grant.compose.declared.2' }),
  ));
  const blocked = await runtime.resume(
    commandOf(opened.runId, 'cmd.resume.declared', assertOk(await runtime.inspect(opened.runId)).seq),
    'task.compose',
  );
  assertRejected(blocked, 'runtime.gap-not-cleared');

  runtime.setCatalog({ catalog: compileCatalog() });
  const beforeResume = assertOk(await runtime.inspect(opened.runId));
  assertOk(await runtime.resume(
    commandOf(opened.runId, 'cmd.resume.declared.2', beforeResume.seq),
    'task.compose',
  ));
  const finished = assertOk(await runtime.runUntilQuiescent(opened.runId));
  assert.equal(finished.view.tasks['task.compose'], 'Succeeded');
  assert.equal(executors.count('offer.compose'), 2, 'the declared capability is now available, so the node runs again');
});
