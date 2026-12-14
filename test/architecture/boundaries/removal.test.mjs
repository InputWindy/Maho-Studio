import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { listSourceFiles } from '../../../scripts/sources.mjs';

async function loadMinimalRuntime(t) {
  const checkout = mkdtempSync(join(tmpdir(), 'minimal-'));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const helper = 'test/work-orders/C07/fixtures.mjs';
  for (const { file, absolute } of listSourceFiles()) {
    if (file !== helper && !/^(?:src\/(?:coordination|core|evidence|registry|runtime)|host\/storage)\/.*\.mjs$/.test(file)) continue;
    const destination = join(checkout, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(absolute, destination);
  }
  return import(pathToFileURL(join(checkout, helper)));
}

test('A01 deterministic computation survives removal of inference and learning tools', async (t) => {
  const api = await loadMinimalRuntime(t);
  const { runtime, policy, executors, evidence } = await api.openFixture(t);
  const input = api.sceneValue('alpha');
  executors.setBehaviour('offer.compose', ({ invocation }) => api.producedCandidate(invocation.inputs.source.artifact.content));
  executors.setBehaviour('offer.finish', ({ invocation }) => api.producedCandidate(invocation.inputs.candidate.artifact.content));
  const plan = api.branchPlan({ sceneSeed: 'alpha' });
  plan.tasks = plan.tasks.filter(({ taskId }) => taskId !== 'task.compile');
  const { runId } = api.assertOk(await runtime.open('cmd.open.compute', plan, policy.digest));
  const view = await api.drive(runtime, runId);
  assert.equal(view.tasks['task.compose'], 'Succeeded');
  assert.equal(view.tasks['task.finish'], 'Succeeded');
  assert.equal(executors.count('offer.compose'), 1);
  assert.equal(executors.count('offer.finish'), 1);
  assert.deepEqual(executors.lastRequest('offer.finish').invocation.inputs.candidate, api.candidateValue(input.artifact.content));
  await evidence.close();
});

test('A02 without specialist plugins only the branch missing its provider is suspended', async (t) => {
  const api = await loadMinimalRuntime(t);
  const { runtime, policy, executors, evidence } = await api.openFixture(t);
  executors.setBehaviour('offer.compose', () => api.producedCandidate('input'));
  executors.setBehaviour('offer.finish', () => api.producedCandidate('result'));
  const { runId } = api.assertOk(await runtime.open('cmd.open.partial', api.branchPlan(), policy.digest));
  const view = await api.drive(runtime, runId);
  assert.equal(view.tasks['task.compile'], 'Suspended');
  assert.equal(view.tasks['task.finish'], 'Succeeded');
  const { gap, attempts } = api.assertOk(await runtime.inspectGap(runId, 'task.compile'));
  assert.equal(gap.gapType, 'CapabilityMissing');
  assert.equal(attempts.length, 0);
  await evidence.close();
});
