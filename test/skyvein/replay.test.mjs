import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeFamily } from '../../scripts/skyvein.mjs';
import { sha256Bytes } from '../../sdk/index.mjs';

test('A4 round trip reproduces one specimen from scratch across two independent deliveries', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'A4 replay '));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const source = join(import.meta.dirname, '../../art/standards/native/Skyvein.blend');
  const before = sha256Bytes(readFileSync(source));
  const snapshots = [];
  for (const label of ['first', 'second']) {
    const outputDirectory = join(folder, label);
    const input = { outputDirectory, count: 1, seed: 45 };
    const read = name => readFileSync(join(outputDirectory, name));
    const result = await executeFamily(input);
    assert.equal(result.statusType, 'Completed');
    assert.equal(result.frames, 10);
    assert.equal(result.plants.length, 1);
    assert.equal(result.source.digest, before);
    assert.equal(sha256Bytes(read('Plants/A4.blend')), before);
    assert.deepEqual(JSON.parse(read('receipt.json')), result);
    for (const [name, hash] of Object.entries(result.digests)) {
      assert.equal(sha256Bytes(read(name)), hash, name);
    }
    const frames = Object.keys(result.digests).filter(name => name.endsWith('.png'));
    assert.equal(frames.length, result.frames);
    const page = read('index.html').toString('utf8');
    for (const path of frames) assert.ok(page.includes('src="' + path + '"'));
    const [plant] = result.plants;
    assert.equal(plant.clearance.pairsAtAllLevels, 44550);
    assert.equal(plant.clearance.intersections, 0);
    assert.equal(plant.vine.anchors, 100);
    assert.equal(plant.id, 'Ivy-01');
    assert.match(plant.semanticDigest, /^sha256:[a-f0-9]{64}$/);
    snapshots.push([result.planDigest, plant.semanticDigest, result.digests[plant.recipe]]);
    await assert.rejects(executeFamily(input), /already exists/);
    assert.deepEqual(JSON.parse(read('receipt.json')), result);
  }
  assert.deepEqual(snapshots[0], snapshots[1]);
  assert.equal(sha256Bytes(readFileSync(source)), before);
});
