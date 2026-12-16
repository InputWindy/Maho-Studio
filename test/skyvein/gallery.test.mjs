import assert from 'node:assert/strict';
import test from 'node:test';
import { renderGallery } from '../../plugins/blender/skyvein/gallery.mjs';

test('gallery links every local still and native asset once in plan order, including the parent', () => {
  for (const length of [1, 10, 32]) {
    const recipes = Array.from({ length }, (_, i) => ({ id: 'Ivy-' + String(length - i).padStart(2, '0') }));
    const html = renderGallery({ recipes });
    const ids = ['Family', 'A4', ...recipes.map(r => r.id)];
    const stills = ids.flatMap(id => Array.from({ length: id === 'Family' ? 2 : 4 },
      (_, i) => `Plates/${id}/0${i + 1}.png`));
    assert.deepEqual([...html.matchAll(/href="Plants\/([^"]+)\.blend"/g)].map(m => m[1]), ids);
    for (const attribute of ['src', 'href']) {
      const links = [...html.matchAll(new RegExp(attribute + '="(Plates/[^"]+)"', 'g'))];
      assert.deepEqual(links.map(m => m[1]), stills);
    }
    assert.doesNotMatch(html, /https?:|<script|undefined/);
    assert.equal(html, renderGallery({ recipes }));
  }
});

test('gallery provides independent group and single-plant switches with visible defaults', () => {
  const html = renderGallery({ recipes: [{ id: 'Ivy-01' }] });
  assert.equal(html.match(/name="family"/g).length, 2);
  assert.equal(html.match(/name="view"/g).length, 4);
  assert.match(html, /name="family" value="1" checked><span>叶片合影/);
  assert.match(html, /name="view" value="2" checked><span>整株/);
  for (const [i, label] of ['单叶正面', '整株', '叶背', '斜侧面'].entries()) {
    assert.ok(html.includes(`src="Plates/Ivy-01/0${i + 1}.png" loading="lazy" width="1440" height="960" alt="Ivy-01 · ${label}"`));
  }
});

test('gallery rejects colliding identifiers, path traversal and markup', () => {
  for (const id of ['A4', 'family', 'ivy-01', '../secret', 'x"><a', undefined]) {
    assert.throws(() => renderGallery({ recipes: [{ id: 'Ivy-01' }, { id }] }), /identifier/);
  }
});
