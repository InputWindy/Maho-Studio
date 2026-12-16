import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isValidDigest, sha256Bytes } from '../../../sdk/index.mjs';
import {
  buildBlenderCommand, createNodeProcessRunner, detectBlenderBinary, normalizeProcessResult, sha256File,
} from '../session/process_port.mjs';
import { runBatch } from '../proofs/index.mjs';
import { renderGallery } from './gallery.mjs';
import { planFamily } from './planner.mjs';

const runner = createNodeProcessRunner();
const scriptDirectory = join(import.meta.dirname, 'scripts');
const issues = ['openEdges', 'winding', 'degenerate', 'componentsOutsideShell',
  'selfIntersections', 'zeroAreaUV', 'outsideUV'];
const images = ['Skyvein · Chlorophyll', 'Skyvein · Tissues'];
const withinTolerance = x => Number.isFinite(x) && x >= 0 && x <= 1e-6;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function verifyReport(report, digest) {
  check(isValidDigest(digest) && report?.source === digest.slice(7), 'Readback source mismatch');
  check(Array.isArray(report.problems) && report.problems.length === 0, 'Readback reported defects');
}

export function verifyLeafReport(report, recipe, digest, seen) {
  verifyReport(report, digest);
  const { id, parentDigest } = recipe;
  const { prototypes, vine, clearance, semanticDigest } = report;
  check(report.cultivar === id && report.parentDigest === parentDigest && isValidDigest(parentDigest),
    'Candidate or parent mismatch');
  check(isValidDigest(semanticDigest) && !seen.has(semanticDigest), 'Invalid or duplicate semantic digest');
  check(vine?.instances === 100 && vine.anchors === 100 && vine.seeds === 100 &&
    vine.branches === 16 && withinTolerance(vine.maxRootGapM), 'Invalid branch or leaf inventory');
  check(clearance?.pairsAtAllLevels === 44550 && clearance.intersections === 0, 'Incomplete clearance');
  const material = 'Skyvein - ' + id;
  check(Array.isArray(prototypes) && prototypes.length === 3 && prototypes.every((mesh, i) =>
    mesh.name === id + ' - L' + i && Number.isSafeInteger(mesh.triangles) && mesh.triangles > 0 &&
    (!i || mesh.triangles < prototypes[i - 1].triangles) &&
    issues.every(field => mesh.issues?.[field] === 0) && withinTolerance(mesh.rootErrorM) &&
    withinTolerance(mesh.tipErrorM) && Number.isFinite(mesh.volumeM3) && mesh.volumeM3 > 0 &&
    mesh.materials?.[0] === material && mesh.materials[1] === 'Skyvein · Petiole'), 'Invalid leaf mesh');
  const leaf = report.materials?.[material];
  check(leaf?.uv?.includes('LeafUV') && images.every(name => leaf.images?.includes(name) &&
    /^[a-f0-9]{64}$/.test(report.images?.[name])), 'Missing tissue connection or image');
  const levels = Object.values(report.static ?? {});
  check(report.static?.Solitary === 0 && levels.length === 101 &&
    levels.every(level => [0, 1, 2].includes(level)), 'Invalid linked mesh inventory');
  seen.add(semanticDigest);
  return { id, semanticDigest, vine, clearance, triangles: prototypes.map(mesh => mesh.triangles) };
}

export function verifyFamilyReport(report, plan, digest) {
  verifyReport(report, digest);
  const ids = ['A4', ...plan.recipes.map(recipe => recipe.id)];
  check(report.count === ids.length && Object.keys(report.vines ?? {}).length === ids.length &&
    ids.every(id => {
      const vine = report.vines[id];
      return vine?.leaves === 100 && vine.anchors === 100 && withinTolerance(vine.maxRootGapM);
    }), 'Incomplete family');
  for (const [camera, prefix] of [['Portrait', 'Blade - '], ['Garden', 'Display - ']]) {
    const view = report.views?.[camera];
    check(Array.isArray(view?.rows) && view.rows.every(row => Array.isArray(row) && row.length) &&
      isDeepStrictEqual(view.rows.flat(), ids) && isDeepStrictEqual(view.rows, report.views.Portrait.rows) &&
      Object.keys(view.boundsNdc ?? {}).length === ids.length && ids.every(id => {
        const box = view.boundsNdc[prefix + id];
        return Array.isArray(box) && box.length === 4 && box.every(v => Number.isFinite(v) && Math.abs(v) <= 1) &&
          box[0] < box[2] && box[1] < box[3];
      }), 'Invalid family view ' + camera);
  }
}

function write(path, value) {
  writeFileSync(path, typeof value === 'string' || value instanceof Uint8Array
    ? value : JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
}

function regular(path) {
  const stat = lstatSync(path);
  check(stat.isFile() && stat.nlink === 1 && stat.size > 0, 'Expected nonempty private evidence');
  return path;
}

function read(path) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(regular(path))));
}

async function launch(context, id, script, args, blendPath) {
  const { directory, executablePath, receipt } = context;
  const roleType = blendPath ? 'Readback' : 'Build';
  const command = buildBlenderCommand({
    roleType, executablePath, scriptPath: join(scriptDirectory, script), blendPath, arguments: args,
  });
  const { stdout, stderr, ...result } = normalizeProcessResult(await runner({ ...command, cwd: directory }), command);
  const log = 'Logs/' + id + '-' + roleType;
  write(join(directory, log + '.stdout.log'), stdout);
  write(join(directory, log + '.stderr.log'), stderr);
  // Keep raw process streams for local diagnosis only. They can contain machine paths.
  receipt.processes.push({ id, script, ...result });
  check(!result.timedOut && !result.cancelled && !result.spawnErrorCode &&
    !result.signalType && result.exitCode === 0, 'Blender failed, see ' + log + '.stderr.log');
}

const project = id => 'Plants/' + id + '.blend';
const reportFile = id => 'Checks/' + id + '.json';

export function proofPlans(plan) {
  return {
    'singles.json': {
      width: 1440, height: 960, samples: 24,
      jobs: [...plan.recipes.map(recipe => recipe.id), 'A4'].map(id => ({
        id, project: project(id), cameras: ['face', 'vine', 'reverse', 'rim'],
      })),
    },
    'group.json': {
      width: 2400, height: 768, samples: 40,
      jobs: [{ id: 'Family', project: project('Family'), cameras: ['Portrait', 'Garden'] }],
    },
  };
}

export async function produceFamily({ seed, count, outputDirectory }, { source, bytes }, start = performance.now()) {
  const parentDigest = source.digest;
  check(sha256Bytes(bytes) === parentDigest, 'Parent digest mismatch');
  const plan = planFamily({ seed, count, parentDigest });
  const directory = resolve(outputDirectory);
  const file = name => join(directory, name);
  const digests = {};
  const receipt = {
    schemaVersion: plan.schemaVersion, operatorId: plan.operatorId, source, count, seed,
    planDigest: plan.planDigest, statusType: 'Failed', plants: [], processes: [], frames: 0, digests,
  };
  // Record sealed files when they are produced. Re-check them after all native work.
  const seal = async name => digests[name] = await sha256File(regular(file(name)));
  const save = async (name, value) => {
    write(file(name), value);
    await seal(name);
  };
  const verifyFiles = async () => {
    for (const [name, digest] of Object.entries(digests)) {
      check(await sha256File(regular(file(name))) === digest, 'Evidence changed ' + name);
    }
  };
  mkdirSync(dirname(directory), { recursive: true });
  mkdirSync(directory);
  try {
    for (const folder of ['Plants', 'Checks', 'Recipes', 'Logs']) mkdirSync(file(folder));
    await save('plan.json', plan);
    await save(project('A4'), bytes);
    check(digests[project('A4')] === parentDigest, 'Parent copy changed');
    const binary = detectBlenderBinary();
    check(binary.statusType === 'Found', 'Blender executable missing');
    const executablePath = resolve(binary.binaryPath);
    const context = { directory, executablePath, receipt };
    receipt.blenderDigest = await sha256File(executablePath);
    const seen = new Set();
    for (const recipe of plan.recipes) {
      const { id } = recipe;
      const recipePath = 'Recipes/' + id + '.json';
      await save(recipePath, recipe);
      const blend = file(project(id));
      const report = reportFile(id);
      await launch(context, id, 'generate.py', [file(project('A4')), file(recipePath), blend]);
      const digest = await seal(project(id));
      await launch(context, id, 'inspect_leaf.py', [file(report)], blend);
      await seal(report);
      const measurement = verifyLeafReport(read(file(report)), recipe, digest, seen);
      receipt.plants.push({ ...measurement, project: project(id), recipe: recipePath, report });
    }

    await verifyFiles();
    await launch(context, 'Family', 'family.py', [directory]);
    const familyDigest = await seal(project('Family'));
    await launch(context, 'Family', 'inspect_family.py', [directory], file(project('Family')));
    await seal(reportFile('Family'));
    verifyFamilyReport(read(file(reportFile('Family'))), plan, familyDigest);

    mkdirSync(file('Plates'));
    for (const [name, proofs] of Object.entries(proofPlans(plan))) {
      await save(name, proofs);
      const result = await runBatch(file(name), file('Plates'));
      check(result.failed === 0 && result.reused === 0 && result.rendered === proofs.jobs.length,
        'Proof batch failed or reused evidence in ' + name + ' ' + JSON.stringify(result.failures.map(f => f.id)));
      for (const job of proofs.jobs) {
        const prefix = 'Plates/' + job.id + '/';
        const evidence = read(file(prefix + 'result.json'));
        check(evidence.input.sourceSha256 === digests[job.project] &&
          evidence.input.tool.blender === receipt.blenderDigest, 'Proof source or tool changed');
        const frames = read(file(prefix + 'frames.json')).frames;
        check(Array.isArray(frames) && frames.length === job.cameras.length, 'Missing frames for ' + job.id);
        for (const [i, frame] of frames.entries()) {
          check(frame.camera === job.cameras[i] && frame.file === String(i + 1).padStart(2, '0') + '.png' &&
            isValidDigest(frame.sha256), 'Unexpected proof for ' + job.id);
          digests[prefix + frame.file] = frame.sha256;
          receipt.frames++;
        }
      }
    }
    check(receipt.frames === 4 * (count + 1) + 2, 'Incomplete proof set');
    await verifyFiles();
    await save('index.html', renderGallery(plan));
    receipt.statusType = 'Completed';
    return receipt;
  } catch (error) {
    receipt.failure = error.code ?? error.name;
    throw error;
  } finally {
    receipt.durationMs = Math.round(performance.now() - start);
    write(file('receipt.json'), receipt);
  }
}
