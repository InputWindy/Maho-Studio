import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { runSheets } from '../../../tools/art-review/sheets.mjs';
import {
  createPng, digestOfBytes, digestOfFile, readPngFile, removeContainer, temporaryContainer,
} from '../../work-orders/C13/harness.mjs';

const cli = join(import.meta.dirname, '../../../tools/art-review/sheets.mjs');
const read = path => JSON.parse(readFileSync(path));
const write = (path, value) => writeFileSync(path, JSON.stringify(value));
const job = (id, cameras = ['主景'], project = 'parts/item.blend') => ({ id, project, cameras });
const digest = digestOfBytes('source');
const tool = { blender: digest, render: digest, revision: digest, evidence: digest, frameWriter: digest };

function workspace(t) {
  const root = temporaryContainer('审片');
  t.after(() => removeContainer(root));
  return root;
}

// Synthetic evidence only. No native project or renderer is present.
function batch(root, name, jobs, { settings = {}, color = () => 42, edit } = {}) {
  const plan = join(root, name + '.json');
  const proofs = join(root, name);
  const conditions = { width: 96, height: 64, samples: 2, ...settings };
  write(plan, { ...conditions, jobs });
  for (const { id, project, cameras } of jobs) {
    const dir = join(proofs, id);
    mkdirSync(dir, { recursive: true });
    const request = { ...conditions, cameras };
    write(join(dir, 'request.json'), request);
    const frames = cameras.map((camera, i) => {
      const file = String(i + 1).padStart(2, '0') + '.png';
      const bytes = createPng({ ...conditions, fill: { r: color(id, i) } });
      edit?.(bytes, id);
      writeFileSync(join(dir, file), bytes);
      return { ...conditions, camera, file, sha256: digestOfBytes(bytes), bytes: bytes.length };
    });
    write(join(dir, 'frames.json'), { frames });
    write(join(dir, 'result.json'), {
      input: { id, project, request, tool, sourceSha256: digest }, sourceAfterSha256: digest,
      statusType: 'Rendered', process: { exitCode: 0 }, reportSha256: digestOfFile(join(dir, 'frames.json')),
    });
  }
  return { plan, proofs };
}

test('sheets preserve plan and camera order across pages, linking each cell to the exact original', t => {
  const root = workspace(t);
  const jobs = [job('Z', Array.from({ length: 10 }, (_, i) => '景' + i)), job('B'), job('A', ['Top', 'Side'])];
  const color = (id, i) => id.charCodeAt(0) + i;
  const { plan, proofs } = batch(root, 'proofs', jobs, { color });
  const out = join(root, 'nested', 'review');
  const run = spawnSync(process.execPath, [cli, '--plan', plan, '--proofs', proofs, '--out', out],
    { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { added: 3, changed: 0, same: 0, removed: 0, pages: 2, index: 'index.json' });
  const index = read(join(out, 'index.json'));
  assert.equal(index.pathBase, 'proofs');
  assert.deepEqual(index.jobs.map(j => j.id), ['Z', 'B', 'A']);
  assert.deepEqual(index.pages.map(p => p.file), ['sheet-001.png', 'sheet-002.png']);
  const pages = index.pages.map(({ file, sha256 }) => {
    assert.equal(digestOfFile(join(out, file)), sha256);
    return readPngFile(join(out, file));
  });
  assert.deepEqual(pages.map(p => [p.width, p.height]), [[1152, 768], [768, 768]]);
  for (const [n, { id, frames }] of index.jobs.entries()) {
    assert.deepEqual(frames.map(f => f.camera), jobs[n].cameras);
    for (const [i, frame] of frames.entries()) {
      const { page, row, column, path, sha256 } = frame;
      assert.deepEqual([page, row, column], n ? [2, n + 1, i + 1] : [1 + Math.floor(i / 9), 1 + Math.floor(i / 3) % 3, 1 + i % 3]);
      assert.equal(path, id + '/' + String(i + 1).padStart(2, '0') + '.png');
      assert.equal(sha256, digestOfFile(join(proofs, path)));
      const { pixels, width } = pages[page - 1];
      assert.equal(pixels[4 * (((row - 1) * 256 + 128) * width + (column - 1) * 384 + 192)], color(id, i));
    }
  }
  assert.throws(() => runSheets({ plan, proofs, out }), { code: 'EEXIST' });
  assert.throws(() => runSheets({ plan, proofs, out: join(proofs, 'nested', 'out') }), { code: 'OutputInsideProofs' });
  assert.ok(!existsSync(join(proofs, 'nested')));
});

test('only exact ordered proofs are omitted, even if the two plans list jobs in different orders', t => {
  const root = workspace(t);
  const pair = ['Front', 'Side'];
  const old = batch(root, 'old', [job('gone'), job('same'), job('pixel', pair), job('project'), job('order', pair)]);
  const current = batch(root, 'new', [job('order', pair.toReversed()), job('project', undefined, 'other.blend'),
    job('same'), job('pixel', pair), job('added')], { color: (id, i) => id === 'pixel' && i === 1 ? 17 : 42 });
  const out = join(root, 'out');
  const options = { ...current, out, previousPlan: old.plan, previousProofs: old.proofs };
  assert.deepEqual(runSheets(options), { added: 1, changed: 3, same: 1, removed: 1, pages: 2, index: 'index.json' });
  const { jobs, removed } = read(join(out, 'index.json'));
  assert.deepEqual(removed, ['gone']);
  assert.deepEqual(jobs.map(j => j.changeType), ['Changed', 'Changed', 'Same', 'Changed', 'Added']);
  assert.equal(jobs[2].frames[0].path, 'same/01.png');
  assert.equal(jobs[2].frames[0].page, undefined);
  assert.equal(jobs[3].frames[0].row, 3);
  const identical = join(root, 'identical');
  const result = runSheets({ ...options, ...old, out: identical });
  assert.deepEqual(result, { added: 0, changed: 0, same: 5, removed: 0, pages: 0, index: 'index.json' });
  assert.deepEqual(readdirSync(identical), ['index.json']);
  assert.deepEqual(read(join(identical, 'index.json')).pages, []);
  const resampled = batch(root, 'resampled', [job('same')], { settings: { samples: 8 } });
  assert.equal(runSheets({ ...options, ...resampled, out: join(root, 'samples') }).changed, 1);
});

test('reject damaged current, omitted and removed evidence before writing a review', t => {
  const root = workspace(t);
  const old = batch(root, 'old', [job('A'), job('gone')]);
  const current = batch(root, 'new', [job('A')]);
  const out = join(root, 'out');
  const run = () => runSheets({ ...current, out, previousPlan: old.plan, previousProofs: old.proofs });
  for (const [source, id, file, corrupt, code] of [
    [current, 'A', 'request.json', v => v.samples++, 'InvalidEvidence'],
    [current, 'A', 'result.json', v => v.input.project = 'other.blend', 'InvalidEvidence'],
    [current, 'A', 'result.json', v => v.sourceAfterSha256 = digestOfBytes('drift'), 'InvalidEvidence'],
    [old, 'gone', 'result.json', v => v.process.exitCode = 1, 'InvalidEvidence'],
    [old, 'A', 'frames.json', v => v.frames[0].bytes++, 'ReportDigestMismatch'],
    [current, 'A', '01.png', null, 'InvalidFrame'],
    [old, 'A', '01.png', null, 'InvalidFrame'],
    [old, 'gone', '01.png', null, 'InvalidFrame'],
  ]) {
    const path = join(source.proofs, id, file);
    const saved = readFileSync(path);
    if (corrupt) {
      const value = read(path);
      corrupt(value);
      write(path, value);
    } else writeFileSync(path, createPng({ width: 96, height: 64 }));
    assert.throws(run, { id, code });
    assert.ok(!existsSync(out));
    writeFileSync(path, saved);
  }
  writeFileSync(join(old.proofs, 'gone', 'stray.PNG'), 'extra');
  assert.throws(run, { code: 'InvalidEvidence', id: 'gone' });
  linkSync(join(current.proofs, 'A', '01.png'), join(root, 'linked.png'));
  assert.throws(run, { code: 'InvalidEvidence', id: 'A' });
});

test('even a removed frame with intact digests and CRC must be decodable', t => {
  const root = workspace(t);
  const old = batch(root, 'old', [job('removed')], { edit(bytes) {
    bytes[24] = 16;
    bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
  } });
  const current = batch(root, 'new', [job('A')]);
  assert.throws(() => runSheets({ ...current, previousPlan: old.plan, previousProofs: old.proofs, out: join(root, 'out') }),
    { code: 'UnsupportedPng', id: 'removed', batchType: 'Previous' });
});

test('sheets CLI rejects incomplete comparisons and duplicate arguments', () => {
  for (const extra of [['--previous-plan', 'old'], ['--previous-proofs', 'old'], ['--out', 'twice']]) {
    const run = spawnSync(process.execPath, [cli, '--plan', 'file', '--proofs', 'input', '--out', 'dir', ...extra],
      { windowsHide: true });
    assert.equal(run.status, 2);
  }
});
