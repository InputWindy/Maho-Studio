import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { strata } from '../../plugins/blender/botany/sample.mjs';
import { renderGallery } from '../../plugins/blender/botany/gallery.mjs';
import { measure } from '../../plugins/blender/botany/trace.mjs';
import {
  buildBlenderCommand, createNodeProcessRunner, detectBlenderBinary,
} from '../../plugins/blender/session/process_port.mjs';

const request = { namespace: 'example.v1', seed: 42, count: 53, axes: ['x', 'y'] };
const gallery = {
  title: '<标题>', items: [{ id: 'B', title: 'B & "C"' }, { id: 'A' }],
  views: { width: 1280, height: 720, labels: Array.from({ length: 12 }, (_, i) => '角度' + i), selected: 9 },
};

test('strata cover each axis independently, unaffected by order or new dimensions', () => {
  const a = strata(request);
  const b = strata({ ...request, axes: ['z', 'y', 'x'] });
  for (const key of request.axes) {
    assert.deepEqual(a[key], b[key]);
    assert.deepEqual(a[key].map(x => Math.floor(x * request.count)).sort((x, y) => x - y),
      Array.from({ length: request.count }, (_, i) => i));
  }
  assert.notDeepEqual(a.x, a.y);
  assert.notDeepEqual(a, strata({ ...request, namespace: 'example.v2' }));
  for (const patch of [{ count: 0 }, { count: 2.1 }, { seed: -1 }, { axes: [] }, { axes: ['x', 'x'] },
    { axes: [''] }, { namespace: '' }]) assert.throws(() => strata({ ...request, ...patch }));
});

test('offline gallery escapes labels, handles double digits and optional overview', () => {
  const html = renderGallery(gallery);
  assert.match(html, /&lt;标题&gt;/);
  assert.match(html, /B &amp; &quot;C&quot;/);
  assert.match(html, /name="view" value="10" checked/);
  assert.match(html, /section:has\(input\[value="12"\]:checked\) .p12/);
  assert.match(html, /src="Plates\/B\/10.png"/);
  assert.doesNotMatch(html, /name="family"|合影|合集|<script|https?:/);
  assert.deepEqual([...html.matchAll(/href="Plants\/([^"]+)\.blend"/g)].map(m => m[1]), ['B', 'A']);
  const family = { id: 'Both', views: { ...gallery.views, labels: ['<合影>'], selected: 0 } };
  assert.match(renderGallery({ ...gallery, family }), /name="family" value="1" checked><span>&lt;合影&gt;/);
  for (const patch of [{ items: [] }, { items: [{ id: '../x' }] }, { items: [{ id: 'CON' }] },
    { family: { ...family, id: 'a' } }, { views: { ...gallery.views, selected: 12 } },
    { views: { ...gallery.views, width: -1 } }, { title: '' }]) {
    assert.throws(() => renderGallery({ ...gallery, ...patch }));
  }
});

test('successful calls are counted only in the innermost asynchronous scope', async () => {
  strata(request);
  const [a, b] = await Promise.all([measure(async () => {
    strata(request);
    const nested = await measure(() => renderGallery(gallery));
    assert.deepEqual(nested.counts, { gallery: 1 });
    assert.throws(() => strata({ ...request, count: 0 }));
    strata(request);
    return 7;
  }), measure(async () => renderGallery(gallery))]);
  assert.deepEqual(a, { counts: { strata: 2 }, value: 7 });
  assert.deepEqual(b, { counts: { gallery: 1 }, value: renderGallery(gallery) });
});

test('native orthographic cameras keep aligned subjects disjoint, in frame and isolated', async () => {
  const binary = detectBlenderBinary();
  assert.equal(binary.statusType, 'Found');
  const command = buildBlenderCommand({
    executablePath: binary.binaryPath, roleType: 'Build', scriptPath: join(import.meta.dirname, 'album.py'),
  });
  const result = await createNodeProcessRunner()(command);
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Album projections verified/);
});
