// The first process dies after a native save but before independent verification.
// The second process only receives the project root, never the first runtime's objects.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalDigest } from '../../../src/core/canonical.mjs';
import { computeRef } from '../../../src/core/validators.mjs';
import { createEvidenceService } from '../../../host/storage/index.mjs';
import { createRuntime } from '../../../src/runtime/index.mjs';
import {
  assertOk, commandOf, grantFor, makeManifest, makeOperator, makeType,
  outputBinding, planOf, policyOf, port, taskOf, valueBinding,
} from '../../work-orders/C07/fixtures.mjs';
import {
  createNodeProcessRunner, detectBlenderBinary, executeBlenderBuild, sha256File,
} from '../../../plugins/blender/session/index.mjs';

export const INTERRUPTED = 73;
const project = makeType('native.project', null, 'Artifact');
const recipe = makeType('native.recipe', { shapeType: 'Text' });
const build = makeOperator('native.build', 'Compute',
  { recipe: port(recipe), baseline: port(project, true) }, { project: port(project) });
const manifest = makeManifest('native.session', [{
  offerId: 'native.produce', operator: computeRef(build), features: [],
  repeatabilityType: 'Variable', commitType: 'None',
}]);

export function part(name, location) {
  return {
    recipeVersion: '1.0.0', sceneName: 'Assembly',
    render: { engineType: 'CYCLES', deviceType: 'CPU' },
    collections: [{ name }],
    primitives: [{ name, location, collection: name, primitiveType: 'cube' }],
  };
}

function task(name, location, prior) {
  const inputs = {
    recipe: valueBinding({ storageType: 'Inline', type: computeRef(recipe), value: JSON.stringify(part(name, location)) }),
  };
  if (prior) inputs.baseline = outputBinding(prior, 'project');
  return taskOf({ taskId: name, operator: build, inputs, after: prior ? [prior] : [], timeoutMs: 180000 });
}

export const plan = planOf([task('base', [1, 2, 0]), task('addition', [1, 2, 1], 'base')]);
export const policy = policyOf();

export async function authorize(runtime, runId, taskId, grantId) {
  const request = assertOk(await runtime.grantRequest(runId, taskId));
  const view = assertOk(await runtime.inspect(runId));
  const bound = assertOk(await runtime.bind(commandOf(runId, 'bind.' + grantId, view.seq),
    grantFor(request, { grantId, expiresAt: new Date(Date.now() + 900000).toISOString() })));
  if (view.tasks[taskId] === 'Suspended') {
    assertOk(await runtime.resume(commandOf(runId, 'resume.' + grantId, bound.seq), taskId));
  }
}

async function interruptReadback(request, directory) {
  const reader = spawn(request.executablePath, request.argv, {
    windowsHide: true, shell: false, stdio: 'ignore', cwd: request.cwd, env: request.environment,
  });
  const closed = once(reader, 'close');
  await once(reader, 'spawn');
  assert.equal(reader.kill('SIGKILL'), true);
  const [exitCode, signal] = await closed;
  assert.ok(signal === 'SIGKILL' || (exitCode !== null && exitCode !== 0));
  writeFileSync(join(directory, 'interruption.json'), JSON.stringify({ pid: reader.pid, exitCode, signal }));
  // No service.close(), receipt or settlement. Everything after this runs in the new host.
  process.exit(INTERRUPTED);
}

export async function startHost(root, interrupt = false) {
  const detection = detectBlenderBinary();
  assert.equal(detection.statusType, 'Found', 'A10 blocked: Blender is required');
  const blenderPath = detection.binaryPath;
  const environment = await sha256File(blenderPath);
  const provider = {
    offerId: manifest.offers[0].offerId, manifest: canonicalDigest(manifest), environment,
    packageDigest: await sha256File(import.meta.filename),
  };
  const evidence = await createEvidenceService({ root: join(root, 'evidence') });
  const store = evidence.contentStore;
  const run = createNodeProcessRunner();
  const executor = {
    async execute({ invocation }) {
      const { taskId, attemptId } = invocation.attempt;
      const directory = join(root, 'work', attemptId);
      appendFileSync(join(root, 'dispatch.log'), attemptId + '\n');
      mkdirSync(directory, { recursive: true });
      const document = JSON.parse(invocation.inputs.recipe.value);
      const prior = invocation.inputs.baseline?.artifact;
      if (prior) {
        const filePath = join(directory, 'input.blend');
        writeFileSync(filePath, (await store.readArtifact(prior)).bytes, { flag: 'wx' });
        document.baseline = { baselineType: 'File', filePath };
      }
      const result = await executeBlenderBuild({
        recipe: document, blenderPath, outputDirectory: directory,
        runner: (request) => interrupt && prior && request.roleType === 'Readback'
          ? interruptReadback(request, directory)
          : run(request),
      });
      if (result.statusType !== 'Produced') {
        return { statusType: 'Failed', diagnostics: result.diagnostics };
      }
      const artifact = await store.sealArtifact(readFileSync(result.targetPath), prior ? [prior.content] : []);
      assert.equal(artifact.content, result.targetSha256);
      writeFileSync(join(root, taskId + '.json'), JSON.stringify(artifact), { flag: 'wx' });
      return {
        statusType: 'Produced', diagnostics: [],
        outputs: { project: { type: computeRef(project), storageType: 'Artifact', artifact } },
      };
    },
  };
  const runtime = createRuntime({
    actorId: 'production.host', evidence, policy, clock: () => new Date(),
    environment: () => environment, resolveExecutor: () => executor,
    catalog: { contracts: { types: [project, recipe], operators: [build] }, manifests: [manifest], providers: [provider] },
  });
  return { runtime, evidence, blenderPath };
}

if (import.meta.main) {
  const { runtime } = await startHost(process.argv[2], true);
  const { runId } = assertOk(await runtime.open('cmd.open', plan, policy.digest));
  await authorize(runtime, runId, 'base', 'grant.base');
  const settled = assertOk(await runtime.runUntilQuiescent(runId));
  assert.equal(settled.view.tasks.base, 'Succeeded', JSON.stringify(assertOk(await runtime.inspectGap(runId, 'base'))));
  await authorize(runtime, runId, 'addition', 'grant.addition');
  const state = assertOk(await runtime.runUntilQuiescent(runId));
  assert.fail('No interruption occurred: ' + JSON.stringify(state));
}
