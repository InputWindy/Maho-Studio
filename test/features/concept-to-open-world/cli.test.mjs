import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';

import { inspectPng } from '../../../plugins/concept-to-open-world/image.mjs';

const cli = resolve(import.meta.dirname, '../../../plugins/concept-to-open-world/cli.mjs');
const hash = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

function chunk(name, data = Buffer.alloc(0)) {
  const block = Buffer.alloc(data.length + 12);
  block.writeUInt32BE(data.length);
  block.write(name, 4, 'ascii');
  data.copy(block, 8);
  block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
  return block;
}

// Synthetic PNG encoder deliberately accepts broken layouts; the decoder must
// reject invalid scanlines even when every chunk's checksum is correct.
function png({ width = 2, height = 1, depth = 8, color = 0, interlace = 0,
  rows = [0, 17, 250], before = [], after = [], data, flags = 0 } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([depth, color, flags, 0, interlace], 8);
  const parts = data ?? [chunk('IDAT', deflateSync(Buffer.from(rows)))];
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    ...before, ...parts, ...after, chunk('IEND')]);
}

test('PNG identity binds all bytes of a view, including split IDAT and interlaced rows', () => {
  // Adam7 visits a two-by-two image in passes 1, 6 and 7.
  const packed = deflateSync(Buffer.from([0, 1, 0, 2, 0, 3, 4]));
  const bytes = png({ height: 2, interlace: 1, data: [
    chunk('IDAT', packed.subarray(0, 4)), chunk('IDAT', packed.subarray(4)),
  ] });
  const view = Buffer.concat([Buffer.alloc(7), bytes, Buffer.alloc(7)]).subarray(7, -7);
  assert.deepEqual(inspectPng(view), { sha256: hash(bytes), width: 2, height: 2 });
  const rgba = png({ width: 1, depth: 16, color: 6, rows: [4, 0, 0, 0, 0, 0, 0, 255, 255] });
  assert.equal(inspectPng(new Uint8Array(rgba)).sha256, hash(rgba));
});

test('PNG rejects truncated or forged bodies, invalid dimensions and invalid compressed streams', () => {
  const valid = png();
  const broken = Buffer.from(valid);
  broken[broken.length - 16] ^= 1;
  const compressed = deflateSync(Buffer.from([0, 1, 2]));
  const badFigures = [
    valid.subarray(1), valid.subarray(0, 11), valid.subarray(0, -2), broken,
    Buffer.concat([valid, Buffer.alloc(1)]), png({ data: [] }), png({ width: 0 }),
    png({ color: 7 }), png({ color: 2, depth: 4 }), png({ interlace: 2 }),
    png({ flags: 1 }), png({ before: [chunk('IHDR')] }), png({ after: [chunk('PLTE')] }),
    png({ rows: [5, 1, 2] }), png({ rows: [0, 1] }), png({ rows: [0, 1, 2, 3] }),
    png({ data: [chunk('IDAT', compressed.subarray(0, -1))] }),
    png({ data: [chunk('IDAT', Buffer.concat([compressed, compressed]))] }),
    png({ data: [chunk('IDAT', compressed), chunk('tEXt'), chunk('IDAT')] }),
  ];
  for (const sample of badFigures) assert.throws(() => inspectPng(sample), { code: 'InvalidPng' });
  assert.throws(() => inspectPng(png({ width: 1 << 30 })), { code: 'ImageLimit' });
  assert.throws(() => inspectPng(png({ before: [chunk('acTL')] })), { code: 'UnsupportedPng' });
});

test('indexed samples respect short palettes after PNG filtering and row padding', () => {
  const base = { color: 3, depth: 2, width: 5, before: [chunk('PLTE', Buffer.alloc(6))] };
  // First 4 indices are 0,1,0,1. Sub filter reconstructs last byte as 0x7f (1 plus unused bits).
  assert.equal(inspectPng(png({ ...base, rows: [1, 17, 110] })).width, 5);
  assert.throws(() => inspectPng(png({ ...base, rows: [1, 17, 111] })), { code: 'InvalidPng' });
  assert.throws(() => inspectPng(png({ ...base, before: [] })), { code: 'InvalidPng' });
});

function attempt(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'studio-ow-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const image = png();
  const file = (name) => join(cwd, name);
  writeFileSync(file('source.png'), image);
  const intent = {
    version: 1, title: '审阅样例', imageSha256: hash(image),
    basis: 'Measured anchors', usageType: 'LocalReview', upAxis: 'Z',
    regions: [{ id: 'r', label: 'Region', protected: false, requiredAssetIds: [] }],
    anchors: [{ id: 'a', label: 'Marker', regionId: 'r', uv: [0.5, 0.25],
      positionMeters: [1, 3, 5], evidenceType: 'Visible', note: 'survey' }],
    sightlines: [], links: [], routes: [], assets: [],
  };
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return { exit: result.status, doc: JSON.parse(result.status === 2 ? result.stderr : result.stdout) };
  };
  const plan = (content = JSON.stringify(intent)) => {
    writeFileSync(file('input.json'), content);
    return run('plan', '--out', '审阅 页', '--image', 'source.png', '--intent', 'input.json');
  };
  return { run, plan, intent, file, image };
}

test('inspect reports source identity without writing; invalid or ambiguous arguments fail', (t) => {
  const { run, image, file } = attempt(t);
  assert.deepEqual(run('inspect', '--image', 'source.png'), {
    exit: 0, doc: { width: 2, height: 1, sha256: hash(image) },
  });
  assert.deepEqual(readdirSync(file('.')), ['source.png']);
  assert.equal(run('inspect', '--image', 'source.png', '--image', 'other').doc.code, 'Usage');
  assert.equal(run('inspect', '--image', 'missing').doc.code, 'InputFile');
  writeFileSync(file('source.png'), image.subarray(0, -12));
  assert.equal(run('inspect', '--image', 'source.png').doc.code, 'InvalidPng');
});

test('plan produces a portable local review and refuses a second attempt at the same path', (t) => {
  const { plan, intent, file, image } = attempt(t);
  const initial = plan();
  assert.equal(initial.exit, 0, JSON.stringify(initial.doc));
  assert.equal(initial.doc.statusType, 'Candidate');
  const json = file('审阅 页/plan.json');
  const report = file('审阅 页/review.html');
  const snapshot = readFileSync(json, 'utf8');
  const html = readFileSync(report, 'utf8');
  assert.equal(JSON.parse(snapshot).revisionDigest, initial.doc.revisionDigest);
  assert.equal(JSON.parse(snapshot).image.sha256, intent.imageSha256);
  assert.ok(html.includes('data:image/png;base64,' + image.toString('base64')));
  intent.title = 'Changed title';
  const second = plan();
  assert.equal(second.exit, 2);
  assert.equal(second.doc.code, 'OutputExists');
  assert.equal(readFileSync(json, 'utf8'), snapshot);
  assert.equal(readFileSync(report, 'utf8'), html);
  assert.deepEqual(readFileSync(file('source.png')), image);
});

test('an unresolved dependency delivers evidence and exits 1', (t) => {
  const { plan, intent, file } = attempt(t);
  intent.regions[0].requiredAssetIds = ['missing'];
  const result = plan();
  assert.equal(result.exit, 1, JSON.stringify(result.doc));
  assert.equal(result.doc.statusType, 'NeedsInput');
  const document = JSON.parse(readFileSync(file('审阅 页/plan.json'), 'utf8'));
  assert.equal(result.doc.issueCount, document.issues.length);
  assert.ok(document.issues.some((issue) => issue.code === 'MissingAsset'));
  assert.ok(existsSync(file('审阅 页/review.html')));
});

test('invalid JSON, ambiguous fields and an unrelated image cannot produce a review', (t) => {
  const { plan, intent, file } = attempt(t);
  assert.equal(plan(Buffer.from([0xff])).doc.code, 'InvalidIntent');
  assert.equal(plan('{').doc.code, 'InvalidIntent');
  assert.equal(plan('{"obj":{"id":"x","\\u0069d":"y"}}').doc.code, 'DuplicateMember');
  intent.imageSha256 = hash(png({ rows: [0, 11, 11] }));
  const result = plan();
  assert.equal(result.exit, 2);
  assert.equal(result.doc.code, 'ImageDigestMismatch');
  assert.equal(existsSync(file('审阅 页')), false);
});

function routeAttempt(t) {
  const { file, run, intent, plan } = attempt(t);
  intent.anchors.push({ ...intent.anchors[0], id: 'b', uv: [0.6, 0.35], positionMeters: [5, 3, 5] });
  intent.links.push({ id: 'path', from: 'a', to: 'b', widthMeters: 3, bidirectional: false });
  intent.routes.push({ id: 'walk', label: 'Walk', anchorIds: ['a', 'b'] });
  intent.regions.push({ id: 'other', label: 'Off path', protected: true, requiredAssetIds: ['unavailable'] });
  intent.anchors.push({ ...intent.anchors[0], id: 'remote', regionId: 'other' });
  const result = plan();
  assert.equal(result.exit, 1, JSON.stringify(result.doc));
  assert.equal(result.doc.statusType, 'NeedsInput');
  const { revisionDigest } = result.doc;
  const profile = { points: [[0, 0], [3, 0], [3, -1], [0, -1]], closed: true, origin: [1.5, 0] };
  writeFileSync(file('profile.json'), JSON.stringify(profile));
  const route = ({ revision = revisionDigest, image = 'source.png', id = 'walk' } = {}) =>
    run('route', '--plan', '审阅 页/plan.json', '--revision', revision, '--route', id,
      '--image', image, '--profile', 'profile.json', '--out', 'handoff');
  return { route, file, revisionDigest, profile, intent };
}

test('route hands off one verified open path despite a separate unresolved region', (t) => {
  const { file, route, profile, intent, revisionDigest } = routeAttempt(t);
  const result = route();
  assert.equal(result.exit, 0, JSON.stringify(result.doc));
  assert.equal(result.doc.statusType, 'Prepared');
  assert.deepEqual(readdirSync(file('handoff')), ['route-input.json']);
  const output = file('handoff/route-input.json');
  const original = readFileSync(output, 'utf8');
  assert.deepEqual(JSON.parse(original), {
    revisionDigest, routeId: 'walk', imageSha256: intent.imageSha256, usageType: 'LocalReview',
    sweepPlan: {
      curveId: 'walk', unitSystem: 'METRIC', scaleLength: 1,
      path: { pathType: 'Polyline', points: [[1, 3, 5], [5, 3, 5]], closed: false },
      profile, frameModeType: 'ZUpConstrained',
    },
  });
  const again = route();
  assert.equal(again.exit, 2);
  assert.equal(again.doc.code, 'OutputExists');
  assert.equal(readFileSync(output, 'utf8'), original);
});

test('route rejects an unbound image, wrong revision, altered derivations and invalid profile', (t) => {
  const { file, route } = routeAttempt(t);
  const refuse = (args, expected) => {
    const result = route(args);
    assert.equal(result.exit, 2, JSON.stringify(result.doc));
    assert.equal(result.doc.code, expected);
    assert.equal(existsSync(file('handoff')), false);
  };
  writeFileSync(file('unrelated.png'), png({ rows: [0, 12, 94] }));
  refuse({ image: 'unrelated.png' }, 'ImageDigestMismatch');
  refuse({ revision: hash('other revision') }, 'RevisionMismatch');
  refuse({ id: 'other' }, 'UnknownRoute');
  const path = file('审阅 页/plan.json');
  const original = readFileSync(path, 'utf8');
  const edit = JSON.parse(original);
  edit.routes[0].lengthMeters = 0;
  writeFileSync(path, JSON.stringify(edit));
  refuse({}, 'PlanMismatch');
  edit.image.width += 1;
  writeFileSync(path, JSON.stringify(edit));
  refuse({}, 'ImageDigestMismatch');
  writeFileSync(path, original);
  writeFileSync(file('profile.json'), '{"points": [], "points": []}');
  refuse({}, 'DuplicateMember');
  writeFileSync(file('profile.json'), '{');
  refuse({}, 'InvalidProfile');
});
