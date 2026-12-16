import assert from 'node:assert/strict';
import test from 'node:test';
import { validatePlan } from '../../plugins/blender/proofs/index.mjs';

const first = { id: 'A', project: '模型/one.blend', cameras: ['正面', '侧面'] };
const plan = { width: 512, height: 288, samples: 4, jobs: [first] };
const reject = input => assert.throws(() => validatePlan(input), { code: 'InvalidPlan' });

test('accept only the closed plan and ordered, distinct cameras', () => {
  assert.deepEqual(validatePlan(structuredClone(plan)), plan);
  for (const changes of [{ jobs: [] }, { jobs: [null] }, { samples: 0 }, { width: 64.5 },
    { height: '288' }, { script: 'extra.py' }]) reject({ ...plan, ...changes });
  for (const changes of [{ cameras: [] }, { cameras: [' '] }, { cameras: ['A', 'A'] },
    { cameras: ['a\0b'] }, { command: 'build' }]) reject({ ...plan, jobs: [{ ...first, ...changes }] });
});

test('reject aliases, reserved names and paths outside the plan directory', () => {
  for (const id of ['a', 'A', 'CON', 'com1', 'a/b', '.', '..', 'a\\b', 'A:', 42]) {
    reject({ ...plan, jobs: [first, { ...first, id }] });
  }
  for (const project of ['../one.blend', 'dir/../one.blend', 'dir\\one.blend',
    '/one.blend', 'one.blend:ads.blend', 'dir/... /one.blend', 'file.txt', 'file\0.blend']) {
    reject({ ...plan, jobs: [{ ...first, project }] });
  }
});
