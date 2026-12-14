import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { detectBlenderBinary, readbackBlenderProject, sha256File } from '../../../plugins/blender/session/index.mjs';
import { assertOk, assertRejected, commandOf } from '../../work-orders/C07/fixtures.mjs';
import { authorize, INTERRUPTED, startHost } from './host.mjs';

function json(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

async function reopen(host, root, name) {
  const ref = json(join(root, name + '.json'));
  const { bytes } = await host.evidence.contentStore.readArtifact(ref, { verify: true });
  const blendPath = join(root, name + '.blend');
  writeFileSync(blendPath, bytes, { flag: 'wx' });
  const result = await readbackBlenderProject({ blendPath, blenderPath: host.blenderPath });
  assert.equal(result.statusType, 'Readable', JSON.stringify(result.diagnostics));
  assert.equal(result.processResult.exitCode, 0);
  assert.equal(result.readback.fileSha256, ref.content);
  assert.equal(result.readback.fileBytes, ref.bytes);
  return { ref, objects: result.readback.objects, version: result.readback.blenderVersion };
}

test('A10 recovers a real interrupted Blender revision only after a fresh grant', async (t) => {
  assert.equal(detectBlenderBinary().statusType, 'Found', 'A10 blocked: set MAHO_BLENDER_DIR to run Blender');
  const root = mkdtempSync(join(tmpdir(), 'native recovery '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const before = spawnSync(process.execPath, [join(import.meta.dirname, 'host.mjs'), root], {
    encoding: 'utf8', shell: false, windowsHide: true, timeout: 360000,
  });
  assert.equal(before.status, INTERRUPTED, before.error?.message ?? before.stderr);
  const calls = () => readFileSync(join(root, 'dispatch.log'), 'utf8').trim().split('\n');
  const [completed, interrupted] = calls();
  const work = join(root, 'work', interrupted);
  const stop = json(join(work, 'interruption.json'));
  assert.ok(stop.pid > 0 && (stop.signal === 'SIGKILL' || (stop.exitCode !== null && stop.exitCode !== 0)));
  const partial = await sha256File(join(work, 'scene.blend'));
  assert.equal(partial, json(join(work, 'build-summary.json')).targetSha256);
  assert.equal(existsSync(join(work, 'readback.json')), false);
  assert.equal(existsSync(join(root, 'addition.json')), false);

  const host = await startHost(root);
  const { runtime, evidence } = host;
  t.after(() => evidence.close());
  const runs = await runtime.recoverFromStore();
  assert.equal(runs.length, 1);
  const [runId] = runs;
  const quiet = assertOk(await runtime.runUntilQuiescent(runId));
  assert.equal(quiet.view.tasks.base, 'Succeeded');
  assert.equal(quiet.view.tasks.addition, 'Suspended');
  const gap = assertOk(await runtime.inspectGap(runId, 'addition'));
  assert.equal(gap.gap.gapType, 'AttemptInterrupted');
  assert.equal(gap.attempts[0].attemptId, interrupted);
  assertRejected(await runtime.resume(commandOf(runId, 'resume.denied', quiet.view.seq), 'addition'), 'runtime.gap-not-cleared');
  assert.deepEqual(calls(), [completed, interrupted]);
  assert.equal(await evidence.contentStore.recordOf(partial), null);

  const base = await reopen(host, root, 'base');
  assert.deepEqual(base.objects.map((item) => item.name), ['base']);
  assert.deepEqual(base.objects[0].location, [1, 2, 0]);
  assert.equal(base.objects[0].mesh.vertexCount, 8);
  assert.equal(await sha256File(join(work, 'input.blend')), base.ref.content);
  await authorize(runtime, runId, 'addition', 'grant.reviewed');
  const settled = assertOk(await runtime.runUntilQuiescent(runId));
  assert.equal(settled.view.tasks.addition, 'Succeeded');
  const attempts = assertOk(await runtime.inspectGap(runId, 'addition')).attempts;
  assert.equal(attempts.length, 2);
  const resumed = attempts[1].attemptId;
  assert.notEqual(resumed, interrupted);
  assert.deepEqual(calls(), [completed, interrupted, resumed]);
  assert.equal(await sha256File(join(root, 'work', resumed, 'input.blend')), base.ref.content);
  assert.equal(await sha256File(join(work, 'scene.blend')), partial);
  assert.equal(await sha256File(join(root, 'work', completed, 'scene.blend')), base.ref.content);

  const final = await reopen(host, root, 'addition');
  assert.deepEqual(final.objects.map((item) => item.name), ['addition', 'base']);
  assert.deepEqual(final.objects[0].location, [1, 2, 1]);
  assert.deepEqual(final.objects[1], base.objects[0]);
  assert.deepEqual(final.ref.dependencies, [base.ref.content]);
  const lineage = assertOk(await evidence.traceLineage(final.ref.content));
  assert.equal(lineage.integrity.binaryIntegrityType, 'Verified');
  assert.deepEqual(lineage.contents.map((item) => item.content), [base.ref.content, final.ref.content].sort());
  assert.equal(lineage.attempts.length, 2);
  t.diagnostic(JSON.stringify({ blender: base.version, stop, calls: calls(), base: base.ref, partial, final: final.ref }));
});
