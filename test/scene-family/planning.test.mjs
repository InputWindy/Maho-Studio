import assert from 'node:assert/strict';
import test from 'node:test';
import { expandAxes, inspectScene, planInstances, selectScenes } from '../../plugins/scene-family/index.mjs';

function part(id, zone = null, needs = []) {
  return { id, family: 'construction', needs, zone };
}
function scene(axes, parts = [part('base')], payload = {}) {
  return { axes, parts, payload };
}

test('inactive water and channel axes disappear transitively', () => {
  const rows = expandAxes([
    { name: 'water', values: ['dry', 'pool', 'river'] },
    { name: 'banks', values: [1, 2], when: { water: ['pool', 'river'] } },
    { name: 'forks', values: [0, 1], when: { banks: [2], water: ['river'] } },
  ]);
  assert.deepEqual(rows, [
    { water: 'dry' }, { water: 'pool', banks: 1 }, { water: 'pool', banks: 2 },
    { water: 'river', banks: 1 }, { water: 'river', banks: 2, forks: 0 },
    { water: 'river', banks: 2, forks: 1 },
  ]);
  for (const invalid of [
    { name: 'future', values: ['a'], when: { later: ['b'] } },
    { name: 'empty', values: [] }, { name: 'duplicate', values: [1, 1] }, { name: 'invalid', values: [2.5] },
  ]) assert.throws(() => expandAxes([invalid]), TypeError);
  assert.throws(() => expandAxes(Array(2).fill({ name: 'count', values: [0] })), /duplicate axis/);
});

test('market building, sign and paving bind in dependency order without moving source data', () => {
  const stall = { ...part('stall', [2, 0, 1], ['road']), family: 'market' };
  const sign = { ...part('sign', null, ['stall', 'road']), family: 'lettering' };
  const site = scene({ street: 'arcade' }, [sign, stall, part('road', [0, 0, 1]), part('lane')]);
  const copy = structuredClone(site);
  const order = ['lane', 'road', 'stall', 'sign'];
  assert.deepEqual(inspectScene(site), { order, conflicts: [] });
  const bindings = Object.fromEntries(order.map((id, i) => [id, { frame: [i, 0], recipe: { label: id } }]));
  const plan = planInstances(site, bindings);
  assert.deepEqual(plan.map(entry => entry.id), order);
  assert.deepEqual(plan.at(-1), { ...sign, ...bindings.sign, needs: ['road', 'stall'] });
  assert.deepEqual(site, copy);
  assert.deepEqual(planInstances({ ...site, parts: site.parts.toReversed() }, bindings), plan);
  assert.throws(() => planInstances(site, { ...bindings, extra: {} }), /binding count/);
  assert.throws(() => planInstances(site, { ...bindings, road: { frame: [Infinity] } }), /invalid frame/);
  assert.throws(() => planInstances(site, { ...bindings, lane: { frame: [1] } }), /missing recipe/);
});

test('cycles and malformed parts fail regardless of selection eligibility', () => {
  const base = part('a');
  for (const parts of [
    [base, base], [part('a', null, ['x'])], [part('a', null, ['b']), part('b', null, ['a'])],
    [part('b', null, ['a', 'a']), base], [part('a', [0, NaN, 1])], [part('a', [0, 0, -1])],
  ]) assert.throws(() => selectScenes({
    candidates: [scene({ layout: 'good' }), scene({ layout: 'bad' }, parts)],
    requests: [{ layout: ['good'] }],
  }), TypeError);
});

test('overlap removes a realization before shape deduplication, tangent circles are legal', () => {
  const parts = [part('x', [3, 3, 1]), part('y', [4, 3, 1])];
  const invalid = scene({ family: 'garden' }, parts);
  const good = scene({ family: 'garden' }, [parts[0], part('y', [5, 3, 1])]);
  assert.deepEqual(inspectScene(invalid).conflicts, [['x', 'y']]);
  assert.throws(() => planInstances(invalid, {}), /overlap/);
  assert.equal(selectScenes({ candidates: [invalid, good], requests: [{}] })[0], good);
  assert.throws(() => selectScenes({ candidates: [invalid], requests: [{}] }), RangeError);
});

test('different payloads and key order cannot evade history or batch uniqueness', () => {
  const a = scene({ wall: 3, dock: 'stone' });
  const b = scene({ dock: 'stone', wall: 3 }, undefined, { seed: 34 });
  const c = scene({ wall: 3 });
  const candidates = [a, b, c];
  assert.throws(() => selectScenes({ candidates, requests: [{ dock: ['stone'] }, { dock: ['stone'] }] }), RangeError);
  assert.deepEqual(selectScenes({ candidates, requests: [{}], history: [b.axes] }), [c]);
  for (const request of [{ floor: [2] }, { dock: [] }, { wall: ['3'] }, { wall: [NaN] }]) {
    assert.throws(() => selectScenes({ candidates, requests: [request] }), TypeError);
  }
});

test('focus prefers a new layout before filling smaller differences', () => {
  const candidates = [
    scene({ layout: 0, tree: 1, pool: 1 }), scene({ layout: 1, tree: 0, pool: 0 }),
  ];
  const input = { candidates, requests: [{}], history: [{ layout: 0, tree: 0, pool: 0 }] };
  assert.equal(selectScenes(input)[0], candidates[0]);
  assert.equal(selectScenes({ ...input, focus: ['layout'] })[0], candidates[1]);
});

test('augmenting paths find a complete assignment when greedy farthest-first gets stuck', () => {
  const candidates = [1, 2, 3].map(room => scene({ room }));
  const requests = [{ room: [1, 3] }, { room: [1, 2] }, { room: [1, 2] }];
  const result = selectScenes({ candidates, requests });
  assert.deepEqual(result.map(c => c.axes.room), [3, 2, 1]);
  assert.deepEqual(selectScenes({ candidates: candidates.toReversed(), requests }), result);
});

test('all 343 three-row subsets agree with exhaustive feasibility', () => {
  const candidates = [1, 2, 4].map(room => scene({ room }));
  for (let i = 0; i < 7 ** 3; i++) {
    const masks = [i % 7 + 1, Math.floor(i / 7) % 7 + 1, Math.floor(i / 49) + 1];
    const [a, b, c] = masks.map(mask => [1, 2, 4].filter(bit => bit & mask));
    const feasible = a.some(x => b.some(y => c.some(z => x !== y && x !== z && y !== z)));
    const requests = [a, b, c].map(room => ({ room }));
    if (!feasible) {
      assert.throws(() => selectScenes({ candidates, requests }), RangeError);
    } else {
      const result = selectScenes({ candidates, requests });
      assert.equal(new Set(result).size, 3);
      result.forEach(({ axes }, j) => assert.ok(requests[j].room.includes(axes.room)));
    }
  }
});
