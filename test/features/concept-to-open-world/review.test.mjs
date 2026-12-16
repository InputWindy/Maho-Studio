import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { inspectPng, planWorld, renderReview } from '../../../plugins/concept-to-open-world/index.mjs';

const bytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const image = inspectPng(bytes);
const reference = {
  version: 1, title: '海岸', imageSha256: image.sha256, basis: '设计尺寸',
  usageType: 'LocalReview', upAxis: 'Z',
  regions: [
    { id: 'a', label: '滨海', protected: false, requiredAssetIds: [] },
    { id: 'b', label: '林地', protected: true, requiredAssetIds: ['m'] },
  ],
  anchors: [
    { id: 'a', label: '远望', regionId: 'a', uv: [0, 0.25], positionMeters: [0, 0, 0], evidenceType: 'Visible', note: '' },
    { id: 'b', label: '岸线', regionId: 'a', uv: [0.75, 1], positionMeters: [3, 4, 0], evidenceType: 'Inferred', note: '' },
    { id: 'c', label: '后山', regionId: 'b', uv: null, positionMeters: null, evidenceType: 'Unknown', note: '' },
  ],
  links: [
    { id: 'first', from: 'a', to: 'b', bidirectional: false, widthMeters: 4 },
    { id: 'second', from: 'a', to: 'c', bidirectional: true, widthMeters: null },
  ],
  routes: [{ id: 'out', label: '往返', anchorIds: ['a', 'b', 'a', 'c'] }],
  sightlines: [{ regionId: 'b', anchorId: 'a' }], assets: [],
};

function render(inputs = {}) {
  return renderReview(planWorld({ ...reference, ...inputs }, image), bytes);
}

test('OW review binds and embeds a single image, no external scripts or files', () => {
  const html = render();
  const data = [...html.matchAll(/src="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(data, ['data:image/png;base64,' + bytes.toString('base64')]);
  assert.doesNotMatch(html, /\b(?:href|action)\s*=|fetch\s*\(|@import\b/i);
  const script = html.match(/<script>([\s\S]+)<\/script>/)[1];
  assert.doesNotThrow(() => new Script(script));
  const hash = createHash('sha256').update(script).digest('base64');
  assert.ok(html.includes("script-src 'sha256-" + hash + "'"));
  assert.throws(() => renderReview(planWorld(reference, image), bytes.subarray(1)), /digest/);
  assert.equal(html, render());
});

test('OW review keeps hostile labels outside script, markup and attributes', () => {
  const label = '"\'><script>malicious()</script>&';
  const input = {
    title: label, basis: label, regions: reference.regions.map(r => ({ ...r, label })),
    anchors: reference.anchors.map(a => ({ ...a, label, note: label })),
    routes: reference.routes.map(r => ({ ...r, label })),
  };
  const html = render(input);
  assert.equal(html.match(/<script>/g).length, 1);
  assert.doesNotMatch(html, /<script>malicious/);
  assert.match(html, /&quot;&#39;&gt;&lt;script&gt;malicious\(\)&lt;\/script&gt;&amp;/);
  assert.equal(html.match(/<script>([\s\S]+)<\/script>/)[1], render().match(/<script>([\s\S]+)<\/script>/)[1]);
});

test('OW review links image markers to regional anchors, retaining unknowns without inventing locations', () => {
  const html = render();
  assert.equal(html.match(/class="pin /g).length, 2);
  assert.equal(html.match(/class="point"/g).length, 2);
  assert.equal(html.match(/class="entry"/g).length, 3);
  assert.match(html, /class="pin Visible" style="left:0%;top:25%"/);
  assert.match(html, /class="pin Inferred" style="left:75%;top:100%"/);
  for (const [, target] of html.matchAll(/aria-controls="([^"]+)"/g)) {
    assert.ok(html.includes('id="' + target + '"'));
  }
  assert.ok(html.includes('保护区') && html.includes('缺少资产') && html.includes('观察地标'));
  assert.ok(html.includes('未连接') && html.includes('位置待定'));
  assert.ok(html.includes('全长 待确定') && html.includes('5 m · 宽 4 m'));
  assert.equal(html.match(/class="segment"/g).length, 1);
});

test('OW review projects equal scales and right-handed orientations and omits undetermined views', () => {
  for (const upAxis of ['Y', 'Z']) {
    const anchors = structuredClone(reference.anchors);
    if (upAxis === 'Y') anchors[1].positionMeters = [3, 0, 4];
    const html = render({ upAxis, anchors });
    const line = html.match(/<line class="segment" x1="([^"]+)" y1="([^"]+)" x2="([^"]+)" y2="([^"]+)"/);
    const [x1, y1, x2, y2] = line.slice(1).map(Number);
    assert.ok(x2 > x1);
    assert.ok((upAxis === 'Y' ? y2 - y1 : y1 - y2) > 0);
    assert.equal((x2 - x1) / Math.abs(y2 - y1), 3 / 4);
  }
  const html = render({ anchors: reference.anchors.map(a => ({ ...a, positionMeters: null })) });
  assert.doesNotMatch(html, /class="plot"|NaN|Infinity/);
  assert.match(html, /还没有世界坐标/);
});

test('OW review places labels beside a vertical route without moving the route itself', () => {
  const anchors = Array.from({ length: 10 }, (_, index) => ({
    id: 'p' + index, regionId: 'a', label: '点' + index, uv: null,
    positionMeters: [0, index, 0], evidenceType: 'Inferred', note: '',
  }));
  const links = anchors.slice(1).map((p, i) => ({
    id: 'l' + i, from: anchors[i].id, to: p.id, widthMeters: null, bidirectional: true,
  }));
  const html = render({
    regions: [reference.regions[0]], anchors, links, sightlines: [],
    routes: [{ id: 'trip', label: '沿岸', anchorIds: anchors.map(p => p.id) }],
  });
  const lines = [...html.matchAll(/<line class="segment" x1="([^"]+)" y1="[^"]+" x2="([^"]+)"/g)];
  assert.equal(lines.length, links.length);
  assert.ok(lines.every(([, x1, x2]) => x1 === x2 && x1 === lines[0][1]));
  const labels = [...html.matchAll(/<text x="([^"]+)" y="0" text-anchor="middle" dominant-baseline="central">/g)];
  assert.equal(labels.length, anchors.length);
  assert.ok(labels.every(([, dx]) => Math.abs(Number(dx)) > 20));
});
