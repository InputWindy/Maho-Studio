import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalDigest } from '../../sdk/index.mjs';
import { planFamily } from '../../plugins/blender/skyvein/planner.mjs';

const request = { seed: 45, count: 2, parentDigest: 'sha256:' + '1'.repeat(64) };

test('v1 regenerates a pinned plan and binds its source and inputs', () => {
  const plan = planFamily(request);
  const { planDigest, ...payload } = plan;
  assert.equal(planDigest, 'sha256:eeda874bac9f34f5ffa09b162e90bbd6e04a32101cd3c77b30983195159431bb');
  assert.equal(planDigest, canonicalDigest(payload));
  assert.deepEqual(planFamily({ count: 2, parentDigest: request.parentDigest, seed: 45 }), plan);
  const next = planFamily({ ...request, seed: 46 });
  assert.notDeepEqual(next.recipes[0].widths, plan.recipes[0].widths);
  const other = planFamily({ ...request, parentDigest: 'sha256:' + '2'.repeat(64) });
  assert.notEqual(other.planDigest, planDigest);
  assert.ok(other.recipes.every(r => r.parentDigest === other.parentDigest));
  plan.recipes[0].widths.fill(0);
  assert.equal(planFamily(request).planDigest, planDigest);
});

test('v1 varies silhouette, tissue and habit independently within a family', () => {
  for (const seed of [0, 45, 0xffffffff]) {
    for (const count of [1, 3, 32]) {
      const { recipes } = planFamily({ ...request, seed, count });
      assert.equal(recipes.length, count);
      for (const field of ['id', 'seed', 'widths', 'pigment', 'habit']) {
        assert.equal(new Set(recipes.map(r => JSON.stringify(r[field]))).size, count);
      }
      for (const [i, r] of recipes.entries()) {
        assert.equal(r.id, 'Ivy-' + String(i + 1).padStart(2, '0'));
        assert.equal(r.widths.length, 22);
        assert.equal(r.widths.at(-1), 0);
        assert.ok(r.widths.slice(0, -1).every(x => x > 0 && x <= 79));
        for (const color of ['base', 'tip', 'edge', 'vein']) {
          assert.equal(r.pigment[color].length, 3);
          assert.ok(r.pigment[color].every(x => x >= 0 && x <= 1));
        }
        assert.ok(r.habit.scale >= .82 && r.habit.scale <= .97);
        assert.ok(r.pigment.border >= 0 && r.pigment.border <= .33);
      }
      for (const get of [r => r.pigment.marbling, r => (r.habit.height - .79) / .21]) {
        const ordered = recipes.map(get).sort((a, b) => a - b);
        assert.ok(ordered.every((v, k) => v >= k / count - .000003 && v <= (k + 1) / count + .000003));
      }
    }
  }
});

test('reject unknown controls, invalid digests, counts and seeds before native work', () => {
  for (const seed of [-1, 2 ** 32, NaN, 1.1, '4', undefined]) {
    assert.throws(() => planFamily({ ...request, seed }), /seed/);
  }
  for (const count of [0, 33, 3.1, '2', null]) {
    assert.throws(() => planFamily({ ...request, count }), /count/);
  }
  for (const parentDigest of ['abc', undefined, null, 'sha256:abc']) {
    assert.throws(() => planFamily({ ...request, parentDigest }), /parentDigest/);
  }
  assert.throws(() => planFamily({ ...request, override: true }), /exactly/);
  assert.throws(() => planFamily(null), /exactly/);
});
