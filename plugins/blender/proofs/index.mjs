import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { inspectFrameEvidence } from '../render/validator.mjs';
import { validatePreview } from '../revision/plan.mjs';
import {
  buildBlenderCommand, createNodeProcessRunner, detectBlenderBinary, normalizeProcessResult, sha256File,
} from '../session/process_port.mjs';

const scriptPath = join(import.meta.dirname, 'render.py');
const scripts = join(import.meta.dirname, '../revision/scripts');
const runner = createNodeProcessRunner({ timeoutMs: 1_800_000 });

function check(condition, message, code = 'InvalidPlan') {
  if (!condition) throw Object.assign(new Error(message), { code });
}

function keys(record, fields) {
  check(record && typeof record === 'object' && !Array.isArray(record) &&
    fields.every(field => Object.hasOwn(record, field)) && Object.keys(record).length === fields.length,
    'Expected exactly ' + fields.join(', '));
}

export function validatePlan(plan) {
  keys(plan, ['width', 'height', 'samples', 'jobs']);
  const { width, height, samples, jobs } = plan;
  check(Array.isArray(jobs) && jobs.length, 'Expected nonempty jobs');
  const ids = new Set();
  for (const job of jobs) {
    keys(job, ['id', 'project', 'cameras']);
    const { id, project, cameras } = job;
    check(typeof id === 'string' && /^[a-z0-9][a-z0-9_-]*$/i.test(id) &&
      !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(id), 'Invalid output id');
    check(!ids.has(id.toLowerCase()), 'Duplicate id ' + id);
    ids.add(id.toLowerCase());
    check(typeof project === 'string' && project.isWellFormed() && /\.blend$/i.test(project) &&
      project.split('/').every(part => part && !/[\\:\x00-\x1f]|[. ]$/.test(part)),
      'Expected a relative project path under the plan directory');
    validatePreview({ width, height, samples, cameras });
  }
  return plan;
}

function write(path, value) {
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
}

export function regular(path) {
  const stat = lstatSync(path);
  check(stat.isFile() && stat.nlink === 1, 'Expected a regular private file', 'InvalidEvidence');
  return path;
}

function read(path) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)));
}

async function toolIdentity(executablePath) {
  const [blender, render, revision, evidence, frameWriter] = await Promise.all([
    executablePath, scriptPath, join(scripts, 'revision.py'), join(scripts, 'revision_evidence.py'),
    join(import.meta.dirname, '../render/scripts/run_experiment.py'),
  ].map(sha256File));
  return { blender, render, revision, evidence, frameWriter };
}

async function launch(directory, blendPath, executablePath, result) {
  const command = buildBlenderCommand({
    roleType: 'Readback', executablePath, blendPath, scriptPath, arguments: [directory],
  });
  const { stdout, stderr, ...process } = normalizeProcessResult(await runner({ ...command, cwd: directory }), command);
  result.process = process;
  write(join(directory, 'stdout.log'), stdout);
  write(join(directory, 'stderr.log'), stderr);
  const errorPath = join(directory, 'error.json');
  if (lstatSync(errorPath, { throwIfNoEntry: false })) {
    check(false, read(regular(errorPath)).message, 'NativeFailed');
  }
  check(!process.timedOut, 'Blender timed out', 'Timeout');
  check(!process.cancelled && !process.spawnErrorCode && process.exitCode === 0,
    'Blender failed, see logs', 'NativeFailed');
}

export function verifyFrames(directory, report, request) {
  const { cameras, width, height, samples } = request;
  check(Array.isArray(report.frames) && report.frames.length === cameras.length,
    'Unexpected frame count', 'InvalidEvidence');
  for (const [index, camera] of cameras.entries()) {
    const frame = report.frames[index];
    const file = String(index + 1).padStart(2, '0') + '.png';
    check(frame?.camera === camera && frame.file === file && frame.width === width &&
      frame.height === height && frame.samples === samples, 'Unexpected conditions for ' + file, 'InvalidEvidence');
    const framePath = regular(join(directory, file));
    const { failures } = inspectFrameEvidence({ framePath, frameBytes: frame.bytes, frameSha256: frame.sha256 }, request);
    check(!failures.length, 'Invalid frame ' + file, 'InvalidFrame');
  }
}

export function failure(error) {
  return { code: error.code ?? 'ExecutionFailed', message: error.message };
}

async function runJob({ id, project, cameras }, settings, context) {
  const { root, out, executablePath, tool } = context;
  const source = join(root, project);
  const local = relative(root, realpathSync(source));
  check(lstatSync(source).isFile() && !isAbsolute(local) && !local.split(/[\\/]/).includes('..'),
    'Project outside plan directory', 'InvalidProject');
  const request = { ...settings, cameras };
  const input = { id, project, sourceSha256: await sha256File(source), request, tool };
  const directory = join(out, id);
  const requestPath = join(directory, 'request.json');
  const reportPath = join(directory, 'frames.json');
  const resultPath = join(directory, 'result.json');
  const existing = lstatSync(directory, { throwIfNoEntry: false });
  if (existing) {
    check(existing.isDirectory(), 'Output is not a private directory', 'Conflict');
    const saved = read(regular(resultPath));
    check(saved.statusType === 'Rendered' && saved.process?.exitCode === 0 && saved.sourceAfterSha256 === input.sourceSha256 &&
      isDeepStrictEqual(saved.input, input) && isDeepStrictEqual(read(regular(requestPath)), request) &&
      await sha256File(regular(reportPath)) === saved.reportSha256, 'Existing evidence conflicts', 'Conflict');
    verifyFrames(directory, read(reportPath), request);
    return 'reused';
  }

  mkdirSync(directory);
  const result = { input, statusType: 'Failed' };
  const start = performance.now();
  try {
    write(requestPath, request);
    try {
      await launch(directory, source, executablePath, result);
    } finally {
      result.sourceAfterSha256 = await sha256File(source);
      check(result.sourceAfterSha256 === input.sourceSha256, 'Source changed during render', 'SourceChanged');
      check(isDeepStrictEqual(tool, await toolIdentity(executablePath)) &&
        isDeepStrictEqual(read(regular(requestPath)), request), 'Tool or request changed during render', 'InputChanged');
    }
    result.reportSha256 = await sha256File(regular(reportPath));
    verifyFrames(directory, read(reportPath), request);
    result.statusType = 'Rendered';
    return 'rendered';
  } catch (error) {
    result.error = failure(error);
    throw error;
  } finally {
    result.durationMs = Math.round(performance.now() - start);
    write(resultPath, result);
  }
}

export async function runBatch(planPath, output) {
  const { jobs, ...settings } = validatePlan(read(planPath));
  const root = realpathSync(dirname(resolve(planPath)));
  const binary = detectBlenderBinary();
  check(binary.statusType === 'Found', binary.diagnostics[0]?.message, 'ToolMissing');
  const executablePath = resolve(binary.binaryPath);
  const tool = await toolIdentity(executablePath);
  const out = resolve(output);
  mkdirSync(out, { recursive: true });
  check(lstatSync(out).isDirectory(), 'Expected output directory', 'Conflict');
  const summary = { rendered: 0, reused: 0, failed: 0, failures: [], evidence: output };
  for (const job of jobs) {
    try {
      const action = await runJob(job, settings, { root, out, executablePath, tool });
      summary[action]++;
    } catch (error) {
      summary.failed++;
      summary.failures.push({ id: job.id, ...failure(error) });
    }
  }
  return summary;
}
