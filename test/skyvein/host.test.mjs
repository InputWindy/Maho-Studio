import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256Bytes, sha256Utf8 } from '../../sdk/index.mjs';
import { executeFamily, parseArguments, resolveParent } from '../../scripts/skyvein.mjs';
import { produceFamily, proofPlans, verifyFamilyReport, verifyLeafReport } from '../../plugins/blender/skyvein/index.mjs';
import { planFamily } from '../../plugins/blender/skyvein/planner.mjs';
import { validatePlan } from '../../plugins/blender/proofs/index.mjs';

const parentDigest = sha256Utf8('parent');
const digest = sha256Utf8('candidate');
const plan = planFamily({ seed: 45, count: 2, parentDigest });
const [recipe] = plan.recipes;

test('Skyvein command accepts one exact set of explicit arguments', async () => {
  const args = ['--out', 'fresh folder', '--seed', '45', '--count', '2'];
  assert.deepEqual(parseArguments(args), { seed: 45, count: 2, outputDirectory: 'fresh folder' });
  for (const invalid of [[], args.slice(0, -1), [...args, '--count', '1'], [...args, '--script', 'other'],
    args.with(1, '--seed'), args.with(3, '4.5'), args.with(5, '2e0'), args.with(3, '-2'), args.with(1, '')]) {
    assert.throws(() => parseArguments(invalid), TypeError);
  }
  await assert.rejects(executeFamily({ ...parseArguments(args), script: 'other' }), TypeError);
});

test('C16 authorizes the catalogued A4 and refuses writes over originals or with substituted bytes', async () => {
  const { source, bytes } = await resolveParent();
  assert.equal(source.assetId, 'local.skyvein');
  assert.equal(source.revision, 'A4');
  assert.equal(source.useType, 'LocalPrototype');
  assert.equal(source.digest, sha256Bytes(bytes));
  const input = { seed: 45, count: 2, outputDirectory: join(import.meta.dirname, '../../art/standards/native') };
  await assert.rejects(executeFamily(input), /already exists/);
  await assert.rejects(produceFamily(input, { source, bytes: bytes.subarray(1) }), /digest mismatch/);
});

function candidate() {
  const material = 'Skyvein - ' + recipe.id;
  const images = ['Skyvein · Chlorophyll', 'Skyvein · Tissues'];
  return {
    source: digest.slice(7), cultivar: recipe.id, parentDigest, semanticDigest: sha256Utf8('geometry'),
    problems: [], vine: { instances: 100, anchors: 100, seeds: 100, branches: 16, maxRootGapM: 0 },
    clearance: { pairsAtAllLevels: 44550, intersections: 0 },
    prototypes: [2000, 1000, 500].map((triangles, i) => ({
      name: recipe.id + ' - L' + i, triangles, volumeM3: 0.00001, rootErrorM: 0, tipErrorM: 0,
      materials: [material, 'Skyvein · Petiole'],
      issues: { openEdges: 0, winding: 0, degenerate: 0, componentsOutsideShell: 0,
        selfIntersections: 0, zeroAreaUV: 0, outsideUV: 0 },
    })),
    materials: { [material]: { uv: ['LeafUV'], images } },
    images: Object.fromEntries(images.map(name => [name, sha256Utf8(name).slice(7)])),
    static: { Solitary: 0, ...Array(100).fill(1) },
  };
}

test('leaf evidence binds source, identities, unique semantics and all levels before assembly', () => {
  const seen = new Set();
  const report = candidate();
  const verify = value => verifyLeafReport(value, recipe, digest, seen);
  for (const patch of [
    { source: parentDigest.slice(7) }, { parentDigest: digest }, { cultivar: 'A4' }, { semanticDigest: null },
    { problems: ['failed'] }, { problems: undefined }, { vine: { ...report.vine, maxRootGapM: 1.1e-6 } },
    { clearance: { pairsAtAllLevels: 44549, intersections: 0 } }, { prototypes: report.prototypes.slice(1) },
    { materials: {} }, { images: {} }, { static: {} },
  ]) assert.throws(() => verify({ ...report, ...patch }));
  const broken = candidate();
  broken.prototypes[1].issues.winding = 1;
  assert.throws(() => verify(broken), /mesh/);
  assert.equal(verify(report).semanticDigest, report.semanticDigest);
  assert.throws(() => verify(report), /duplicate/);
});

test('family readback includes the parent and every display in both cameras', () => {
  const ids = ['A4', ...plan.recipes.map(r => r.id)];
  const view = prefix => ({
    rows: [ids], boundsNdc: Object.fromEntries(ids.map((id, i) => [prefix + id, [i / 3, 0, (i + 1) / 3, 1]])),
  });
  const report = {
    count: ids.length, problems: [], source: digest.slice(7),
    vines: Object.fromEntries(ids.map(id => [id, { leaves: 100, anchors: 100, maxRootGapM: 0 }])),
    views: { Portrait: view('Blade - '), Garden: view('Display - ') },
  };
  verifyFamilyReport(report, plan, digest);
  for (const patch of [{ count: 2 }, { problems: ['overlap'] }, { vines: {} }, { views: {} }]) {
    assert.throws(() => verifyFamilyReport({ ...report, ...patch }, plan, digest));
  }
  report.views.Garden.rows = [['A4', 'Ivy-01', 'Ivy-01']];
  assert.throws(() => verifyFamilyReport(report, plan, digest), /Garden/);
});

test('proof batches preserve A4, camera order, resolution and samples', () => {
  const batches = proofPlans(plan);
  const singles = validatePlan(batches['singles.json']);
  const family = validatePlan(batches['group.json']);
  assert.deepEqual([singles.width, singles.height, singles.samples], [1440, 960, 24]);
  assert.deepEqual(singles.jobs.map(job => job.id), ['Ivy-01', 'Ivy-02', 'A4']);
  for (const job of singles.jobs) assert.deepEqual(job.cameras, ['face', 'vine', 'reverse', 'rim']);
  assert.deepEqual(family, { width: 2400, height: 768, samples: 40,
    jobs: [{ id: 'Family', project: 'Plants/Family.blend', cameras: ['Portrait', 'Garden'] }] });
});
