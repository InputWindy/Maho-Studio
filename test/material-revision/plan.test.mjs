import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateMaterialRevisionPlan } from '../../plugins/blender/revision/index.mjs';

const input = { groups: [], node: '光泽', input: '粗糙度', before: 0.32, after: 0.4 };
const stop = {
  groups: ['Surface', 'Palette'], node: 'Ramp', stop: 0,
  before: [0, 0.2, 0.1, 1], after: [1.4, 0.2, 0.1, 1],
};
const plan = { sourceSha256: 'sha256:' + 'ab'.repeat(32), material: ' 石 ', changes: [input, stop] };
const preview = { cameras: ['Wide', 'Side'], width: 4096, height: 64, samples: 128 };

function rejects(overrides, message) {
  assert.throws(() => validateMaterialRevisionPlan({ ...plan, ...overrides }), { code: 'InvalidPlan', message });
}

test('accepts exact names, nested stops, linear HDR colour sockets and an optional bounded preview', () => {
  const { stop: index, ...colour } = stop;
  const full = {
    ...plan, changes: [input, stop, { ...colour, input: String(index) }],
    preview: { ...preview, cameras: Array.from({ length: 12 }, (_, i) => String(i)) },
  };
  for (const example of [plan, full]) {
    const before = structuredClone(example);
    assert.deepEqual(validateMaterialRevisionPlan(example), before);
  }
});

test('rejects malformed identity, unknown fields, missing fields and ambiguous addresses', () => {
  for (const sourceSha256 of [null, 'a'.repeat(64), plan.sourceSha256.toUpperCase(), plan.sourceSha256 + '0']) {
    rejects({ sourceSha256 }, /sourceSha256/);
  }
  for (const material of [false, '', ' ', 'mat\0erial', '\ud800']) rejects({ material }, /material/);
  rejects({ script: 'run' }, /Unknown field/);
  rejects({ changes: [{ ...input, path: 'attribute' }] }, /Unknown field/);
  rejects({ changes: [{ ...input, node: '' }] }, /node/);
  rejects({ changes: [{ ...input, groups: ['A', 1] }] }, /groups/);
  rejects({ changes: [{ ...input, input: '  ' }] }, /input/);
  rejects({ changes: [{ ...input, stop: 0 }] }, /exactly one/);
  const { input: name, ...unaddressed } = input;
  rejects({ changes: [unaddressed] }, /exactly one/);
  rejects({ changes: [{ input: name }] }, /groups is required/);
  for (const index of [-1, 1.5, '1', 2 ** 53]) rejects({ changes: [{ ...stop, stop: index }] }, /stop/);
});

test('rejects non-finite, mismatched and unchanged values, including scalar ramp stops', () => {
  for (const after of [true, '0.5', null, NaN, Infinity, [1, 2, 3, 4]]) {
    rejects({ changes: [{ ...input, after }] }, /finite/);
  }
  for (const before of [[0, 1, 2], [1, 2, 3, null], [0, 1, 2, -Infinity], new Array(4)]) {
    rejects({ changes: [{ ...stop, before }] }, /finite/);
  }
  rejects({ changes: [{ ...stop, before: 0, after: 1 }] }, /RGBA/);
  for (const change of [input, stop]) {
    rejects({ changes: [{ ...change, after: structuredClone(change.before) }] }, /unchanged/);
  }
});

test('rejects repeated targets, preserving path boundaries even when names contain separators', () => {
  const changes = Array.from({ length: 64 }, (_, i) => ({ ...input, groups: [String(i)] }));
  changes[0].groups = ['A/B'];
  changes[1].groups = ['A', 'B'];
  validateMaterialRevisionPlan({ ...plan, changes });
  rejects({ changes: [...changes, stop] }, /length/);
  rejects({ changes: [] }, /length/);
  for (const change of [input, stop]) {
    rejects({ changes: [change, { ...change, before: change.after, after: change.before }] }, /repeats/);
  }
});

test('requires explicit, distinct cameras and integer resolution and sample budgets', () => {
  rejects({ preview: null }, /preview/);
  rejects({ preview: { ...preview, output: 'frame' } }, /Unknown field/);
  for (const cameras of [[], [''], ['A', 'A'], Array.from({ length: 13 }, (_, i) => String(i))]) {
    rejects({ preview: { ...preview, cameras } }, /cameras/);
  }
  for (const entry of [{ width: 63 }, { height: 4097 }, { samples: 0 }, { samples: 129 }, { width: 64.1 }]) {
    rejects({ preview: { ...preview, ...entry } }, /integer/);
  }
});
