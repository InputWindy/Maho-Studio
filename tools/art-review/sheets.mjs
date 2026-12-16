// Local browsing only. An identical proof does not certify an unchanged project.
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { DIGEST_REGEX, sha256Bytes } from '../../sdk/index.mjs';
import { regular, validatePlan, verifyFrames } from '../../plugins/blender/proofs/index.mjs';
import { composeSheet, MAX_FRAME_BYTES, validateRaster } from './raster.mjs';

function check(ok, code = 'InvalidEvidence') {
  if (!ok) throw Object.assign(new Error(code), { code });
}

const read = path => readFileSync(regular(path));
const parse = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
const digest = value => typeof value === 'string' && DIGEST_REGEX.test(value);

function readJob(root, { id, project, cameras }, settings) {
  const directory = join(root, id);
  const files = new Set(readdirSync(directory));
  check(!files.has('error.json') && ['result.json', 'request.json', 'frames.json'].every(name => files.has(name)));
  const pngs = new Set();
  for (const name of files) {
    const path = regular(join(directory, name));
    if (/\.png$/i.test(name)) {
      check(lstatSync(path).size <= MAX_FRAME_BYTES, 'ImageLimit');
      pngs.add(name);
    }
  }

  const { statusType, process, input, sourceAfterSha256, reportSha256, error } = parse(read(join(directory, 'result.json')));
  check(statusType === 'Rendered' && !error && process?.exitCode === 0 &&
    !process.timedOut && !process.cancelled && !process.spawnErrorCode && !process.signalType);
  check(input?.id === id && input.project === project && digest(sourceAfterSha256) &&
    input.sourceSha256 === sourceAfterSha256 &&
    ['blender', 'render', 'revision', 'evidence', 'frameWriter'].every(key => digest(input.tool?.[key])));
  const request = { ...settings, cameras };
  check(isDeepStrictEqual(input.request, request) &&
    isDeepStrictEqual(parse(read(join(directory, 'request.json'))), request));
  const bytes = read(join(directory, 'frames.json'));
  check(sha256Bytes(bytes) === reportSha256, 'ReportDigestMismatch');
  const report = parse(bytes);
  check(pngs.size === cameras.length && report?.frames && Array.isArray(report.frames) &&
    report.frames.every(frame => pngs.has(frame?.file)));
  verifyFrames(directory, report, request);
  return {
    id, project,
    frames: report.frames.map(({ camera, file, sha256 }) => ({ camera, path: id + '/' + file, sha256 })),
  };
}

function raster(root, { width, height }, { path, sha256 }) {
  return { bytes: read(join(root, path)), width, height, sha256 };
}

function batch(plan, root, previous) {
  const { jobs, ...settings } = validatePlan(parse(read(plan)));
  check(lstatSync(root).isDirectory());
  const ids = new Set(jobs.map(job => job.id));
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) check(ids.delete(entry.name));
    else check(entry.isFile() && !/\.png$/i.test(entry.name));
  }
  check(!ids.size);
  const records = new Map();
  for (const job of jobs) {
    try {
      const record = readJob(root, job, settings);
      // Decode all old frames, including removed ones. Equal current frames have
      // the same verified bytes and dimensions. composeSheet decodes the rest.
      if (previous) for (const frame of record.frames) validateRaster(raster(root, settings, frame));
      records.set(job.id, record);
    } catch (error) {
      throw Object.assign(error, { id: job.id, batchType: previous ? 'Previous' : 'Current' });
    }
  }
  return { settings, records };
}

function createOutput(out, roots) {
  let ancestor = dirname(out);
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
    check(ancestor !== dirname(ancestor), 'InvalidOutput');
    ancestor = dirname(ancestor);
  }
  for (const root of roots) {
    const path = relative(realpathSync(root), realpathSync(ancestor));
    check(isAbsolute(path) || path.split(sep)[0] === '..', 'OutputInsideProofs');
  }
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out);
}

export function runSheets({ plan, proofs, out, previousPlan, previousProofs }) {
  check(Boolean(previousPlan) === Boolean(previousProofs), 'Usage');
  const { settings, records } = batch(plan, proofs, false);
  const previous = previousPlan && batch(previousPlan, previousProofs, true);
  const sameSettings = previous && isDeepStrictEqual(settings, previous.settings);
  const removed = previous ? [...previous.records.keys()].filter(id => !records.has(id)) : [];
  const pages = [];
  const index = { pathBase: 'proofs', ...settings, pages, jobs: [...records.values()], removed };
  const summary = { added: 0, changed: 0, same: 0, removed: removed.length, pages: 0, index: 'index.json' };
  const output = resolve(out);
  createOutput(output, previous ? [proofs, previousProofs] : [proofs]);
  let rows = [];
  function flush() {
    const page = pages.length + 1;
    const file = 'sheet-' + String(page).padStart(3, '0') + '.png';
    const bytes = composeSheet(rows.map(row => row.map(frame => raster(proofs, settings, frame))));
    writeFileSync(join(output, file), bytes, { flag: 'wx' });
    pages.push({ page, file, sha256: sha256Bytes(bytes) });
    rows = [];
  }
  for (const job of index.jobs) {
    const old = previous?.records.get(job.id);
    const same = old && sameSettings && isDeepStrictEqual(old, job);
    job.changeType = !old ? 'Added' : same ? 'Same' : 'Changed';
    summary[job.changeType.toLowerCase()]++;
    if (same) continue;
    for (let i = 0; i < job.frames.length; i += 3) {
      const row = job.frames.slice(i, i + 3);
      rows.push(row);
      row.forEach((frame, column) => Object.assign(frame, { page: pages.length + 1, row: rows.length, column: column + 1 }));
      if (rows.length === 3) flush();
    }
  }
  if (rows.length) flush();
  writeFileSync(join(output, summary.index), JSON.stringify(index, null, 2) + '\n', { flag: 'wx' });
  return { ...summary, pages: pages.length };
}

const usage = 'npm run studio:sheets -- --plan <file> --proofs <dir> --out <new-dir> [--previous-plan <file> --previous-proofs <dir>]';

function main(args) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage);
  const option = { type: 'string', multiple: true };
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      plan: option, proofs: option, out: option, 'previous-plan': option, 'previous-proofs': option,
    } }));
    check(values.plan && values.proofs && values.out && Boolean(values['previous-plan']) === Boolean(values['previous-proofs']) &&
      Object.values(values).every(v => v.length === 1 && v[0].trim()), 'Usage');
  } catch {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  try {
    console.log(JSON.stringify(runSheets({
      plan: values.plan[0], proofs: values.proofs[0], out: values.out[0],
      previousPlan: values['previous-plan']?.[0], previousProofs: values['previous-proofs']?.[0],
    })));
  } catch (error) {
    console.error(JSON.stringify({ code: error.code ?? 'SheetsFailed', batchType: error.batchType, id: error.id }));
    process.exitCode = 1;
  }
}

if (import.meta.main) main(process.argv.slice(2));
