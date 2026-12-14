import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { queryAssetCatalog } from '../../../plugins/asset-library/catalog/index.mjs';
import {
  OFFER_ID, createBlenderSessionExecutor, detectBlenderBinary, sha256File,
} from '../../../plugins/blender/session/index.mjs';
import { part } from './host.mjs';

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'studio 制作 '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('C16 excludes unknown and malformed measurements from hard limits', () => {
  const valid = { assetId: 'valid', byteLength: 8, triangleCount: 2, bounds: { min: [0, 0, 0], max: [1, 1, 1] } };
  for (const [filter, invalid] of [
    [{ byteRange: { maxBytes: 8 } }, [{ byteLength: null }, { byteLength: undefined }, { byteLength: -1 }]],
    [{ triangleRange: { maxTriangleCount: 2 } }, [{ triangleCount: -1 }, { triangleCount: null }]],
    [{ bounds: valid.bounds }, [
      { bounds: { min: [], max: [] } }, { bounds: { min: [0, 0, 1], max: [1, 1, 0] } },
      { bounds: { min: [null, 0, 0], max: [1, 1, 1] } }, { bounds: {} },
    ]],
  ]) {
    const assets = [valid, ...invalid.map((fields) => ({ ...valid, assetId: 'invalid', ...fields }))];
    assert.deepEqual(queryAssetCatalog({ assets }, filter).value, [valid]);
  }
});

test('C11 a missing explicit tool cannot fall through to a different executable', async (t) => {
  const blenderPath = join(temporary(t), 'missing');
  const environment = { MAHO_BLENDER_BIN: process.execPath };
  assert.equal(detectBlenderBinary({ binaryPath: blenderPath, environment }).statusType, 'Missing');
  const probe = await createBlenderSessionExecutor({ blenderPath, environment }).probe(OFFER_ID);
  assert.equal(probe.availabilityType, 'Unavailable');
  assert.equal(probe.diagnostics[0].code, 'ToolMissing');
});

test('C11 only seals the two verified byte sequences, including the readback receipt', async (t) => {
  const workspaceRoot = temporary(t);
  const executor = createBlenderSessionExecutor({ workspaceRoot });
  assert.equal((await executor.probe(OFFER_ID)).availabilityType, 'Ready', 'C11 blocked: Blender required');
  for (const [staging, changed] of [['valid', null], ['project', 'scene.blend'], ['receipt', 'readback.json']]) {
    const result = await executor.execute({
      workspace: { attemptId: staging, staging },
      invocation: { effectType: 'Compute', inputs: { recipe: { storageType: 'Inline', value: part('block', [1, 2, 3]) } } },
    }, {
      progress({ completed }) {
        if (changed && completed === 2) appendFileSync(join(workspaceRoot, staging, 'blender', changed), ' ');
      },
    });
    if (changed) {
      assert.equal(result.statusType, 'Failed');
      assert.equal(result.diagnostics[0].code, 'ArtifactSealFailed');
      assert.equal(result.outputs, undefined);
    } else {
      assert.equal(result.statusType, 'Produced', JSON.stringify(result.diagnostics));
      for (const artifact of result.artifacts) {
        const target = join(workspaceRoot, staging, 'sha256', artifact.content.slice(7));
        assert.equal(await sha256File(target), artifact.content);
      }
    }
  }
});

test('CLI builds and inspects a native file, rejects overwrites, arbitrary flags and broken inputs', async (t) => {
  const root = temporary(t);
  const cli = join(import.meta.dirname, '../../../plugins/blender/session/cli.mjs');
  function run(args, expected, env = process.env) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8', env, windowsHide: true, shell: false, timeout: 180000,
    });
    assert.equal(result.status, expected, result.error?.message ?? result.stderr + result.stdout);
    return args[0] === '--help' ? result.stdout : JSON.parse(result.stdout);
  }
  assert.match(run(['--help'], 0), /inspect --project/);
  const recipe = join(root, 'input.json');
  const output = join(root, 'build');
  const inspect = join(root, 'inspect');
  writeFileSync(recipe, JSON.stringify(part('Item', [0, 0, 0])));
  const build = ['build', '--recipe', recipe, '--out', output];
  assert.equal(run([...build, '--python', recipe], 2).code, 'Usage');
  assert.equal(run(build, 1, { ...process.env, MAHO_BLENDER_BIN: join(root, 'missing') }).code, 'ToolMissing');
  assert.equal(existsSync(output), false);
  const made = run(build, 0);
  assert.equal(made.statusType, 'Produced');
  assert.equal(run(build, 1).code, 'EEXIST');
  const original = await sha256File(made.projectPath);
  const checked = run(['inspect', '--project', made.projectPath, '--out', inspect], 0);
  assert.equal(checked.statusType, 'Readable');
  assert.equal(original, checked.projectDigest);
  assert.equal(await sha256File(made.projectPath), original);
  assert.equal(JSON.parse(readFileSync(checked.readbackPath)).objects[0].name, 'Item');
  const texture = join(root, 'texture.png');
  writeFileSync(texture, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQMAAAD+wSzIAAAABlBMVEX///+/v7+jQ3Y5AAAADklEQVQI12P4AIX8EAgALgAD/aNpbtEAAAAASUVORK5CYII=', 'base64'));
  const edit = part('Added', [0, 0, 1]);
  edit.baseline = { baselineType: 'File', filePath: 'build/scene.blend' };
  edit.materials = [{ name: 'Surface', textures: [{ imageName: 'Color', filePath: 'texture.png', packImages: true }] }];
  edit.primitives[0].materialNames = ['Surface'];
  writeFileSync(recipe, JSON.stringify(edit));
  const changed = run(['build', '--recipe', recipe, '--out', join(root, 'edited')], 0);
  assert.equal(changed.inputDigest, await sha256File(recipe));
  assert.equal(changed.objects, 2);
  assert.deepEqual(changed.resources.map((entry) => entry.digest), [original, await sha256File(texture)]);
  assert.equal(await sha256File(made.projectPath), original);
  edit.materials[0].textures[0].packImages = false;
  writeFileSync(recipe, JSON.stringify(edit));
  const loose = run(['build', '--recipe', recipe, '--out', join(root, 'loose')], 0);
  assert.equal(loose.resources[1].packed, false);
  assert.equal(loose.resources[1].digest, await sha256File(texture));
  edit.materials[0].textures[0].filePath = 'missing.png';
  writeFileSync(recipe, JSON.stringify(edit));
  assert.equal(run(['build', '--recipe', recipe, '--out', join(root, 'no-texture')], 1).code, 'ENOENT');
  const damaged = join(root, 'truncated.blend');
  writeFileSync(damaged, readFileSync(made.projectPath).subarray(0, 64));
  const failed = run(['inspect', '--project', damaged, '--out', join(root, 'failure')], 1);
  assert.equal(failed.statusType, 'Failed');
  assert.equal(failed.code, 'CorruptBlendFile');
  t.diagnostic(JSON.stringify({ version: made.blenderVersion, original, objects: checked.objects, truncated: failed.code }));
});
