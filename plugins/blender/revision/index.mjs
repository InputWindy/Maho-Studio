import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inspectFrameEvidence } from '../render/validator.mjs';
import {
  buildBlenderCommand, createNodeProcessRunner, detectBlenderBinary, normalizeProcessResult, sha256File,
} from '../session/process_port.mjs';
import { validateMaterialRevisionPlan, validateName } from './plan.mjs';

export { validateMaterialRevisionPlan };

const scriptPath = join(import.meta.dirname, 'scripts', 'revision.py');
const frameScriptPath = join(import.meta.dirname, '../render/scripts/run_experiment.py');
const evidenceScriptPath = join(import.meta.dirname, 'scripts', 'revision_evidence.py');
const runProcess = createNodeProcessRunner({ timeoutMs: 1_800_000 });

function check(condition, code, message) {
  if (!condition) throw Object.assign(new Error(message), { code });
}

export function failure(error) {
  return { statusType: 'Failed', code: error.code ?? 'ExecutionFailed', message: error.message };
}

function requestFor({ plan, material }) {
  check((plan === undefined) !== (material === undefined), 'Usage', 'Specify exactly one of plan and material');
  if (plan === undefined) return { material: validateName(material, 'material') };
  // Own the submitted data across asynchronous hashing and process launches.
  return validateMaterialRevisionPlan(structuredClone(plan));
}

function evidenceFile(directory, file) {
  const path = join(directory, file);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  check(stat?.isFile() && stat.nlink === 1 && stat.size > 0, 'InvalidEvidence', `Expected a new nonempty file ${file}`);
  return path;
}

function readReport(directory, file) {
  const report = JSON.parse(readFileSync(evidenceFile(directory, file), 'utf8'));
  check(report && typeof report === 'object' && !Array.isArray(report), 'InvalidEvidence', `Invalid ${file}`);
  return report;
}

async function launch(mode, blendPath, context) {
  const { directory, executablePath, evidence } = context;
  // All three actions open an existing project before invoking the fixed script.
  const command = buildBlenderCommand({
    roleType: 'Readback', executablePath, blendPath, scriptPath, arguments: [mode, directory],
  });
  const { stdout, stderr, ...processResult } = normalizeProcessResult(await runProcess({ ...command, cwd: directory }));
  evidence.processes[mode] = processResult;
  writeFileSync(join(directory, `${mode}.stdout.log`), stdout, { flag: 'wx' });
  writeFileSync(join(directory, `${mode}.stderr.log`), stderr, { flag: 'wx' });
  const { timedOut, cancelled, spawnErrorCode, exitCode } = processResult;
  check(!timedOut, 'Timeout', `${mode} timed out`);
  check(!cancelled, 'Cancelled', `${mode} cancelled`);
  check(!spawnErrorCode, 'SpawnFailed', `Cannot start Blender (${spawnErrorCode})`);
  const hasError = lstatSync(join(directory, 'error.json'), { throwIfNoEntry: false });
  if (exitCode !== 0 || hasError) {
    const message = hasError ? readReport(directory, 'error.json').message : null;
    check(false, 'NativeFailed', typeof message === 'string' ? message : `${mode} exited with ${exitCode}, see logs`);
  }
  const file = `${mode}.json`;
  const report = readReport(directory, file);
  evidence.reports[file] = await sha256File(join(directory, file));
  return report;
}

function scope(materialObjects) {
  check(Array.isArray(materialObjects) && materialObjects.every((name) => typeof name === 'string'),
    'InvalidEvidence', 'Missing material object names');
  return { materialObjectCount: materialObjects.length, materialObjects: materialObjects.slice(0, 5) };
}

async function checkFrames(directory, frames, preview) {
  const cameras = preview?.cameras ?? [];
  check(Array.isArray(frames) && frames.length === cameras.length, 'InvalidEvidence', 'Unexpected frame count');
  const results = [];
  for (const [index, camera] of cameras.entries()) {
    const file = `frame-${String(index + 1).padStart(2, '0')}.png`;
    const frame = frames[index];
    const { width, height, samples } = preview;
    check(frame?.camera === camera && frame.file === file && frame.width === width &&
      frame.height === height && frame.samples === samples, 'InvalidEvidence', `Unexpected conditions for ${file}`);
    const framePath = evidenceFile(directory, file);
    const bytes = lstatSync(framePath).size;
    const sha256 = await sha256File(framePath);
    const { failures } = inspectFrameEvidence({ framePath, frameBytes: bytes, frameSha256: sha256 }, preview);
    check(!failures.length, 'InvalidFrame', `${file} ${failures[0]?.message}`);
    results.push({ camera, file, width, height, samples, bytes, sha256 });
  }
  return results;
}

async function execute(project, request, context) {
  const { directory, evidence } = context;
  const { sourceSha256, material } = evidence;
  if (!request.changes) {
    const { targets, materialObjects } = await launch('inspect', project, context);
    check(Array.isArray(targets), 'InvalidEvidence', 'Missing inspection targets');
    return {
      statusType: 'Inspected', sourceSha256, material, targetCount: targets.length,
      targets: targets.slice(0, 6), report: 'inspect.json', ...scope(materialObjects),
    };
  }

  const baseline = await launch('build', project, context);
  check(baseline.changed === request.changes.length, 'InvalidEvidence', 'Build count differs from the request');
  const candidate = evidenceFile(directory, 'candidate.blend');
  const candidateSha256 = await sha256File(candidate);
  evidence.candidateSha256 = candidateSha256;
  check(candidateSha256 !== sourceSha256, 'InvalidEvidence', 'Candidate is identical to the source');
  let verified;
  try {
    verified = await launch('verify', candidate, context);
  } finally {
    evidence.candidateAfterSha256 = await sha256File(evidenceFile(directory, 'candidate.blend'));
    check(evidence.candidateAfterSha256 === candidateSha256,
      'CandidateChanged', 'Candidate changed during verification');
    check(await sha256File(evidenceFile(directory, 'build.json')) === evidence.reports['build.json'],
      'InvalidEvidence', 'Baseline changed during verification');
  }
  const { changed } = verified;
  check(changed === request.changes.length, 'InvalidEvidence', 'Verified count differs from the request');
  const frames = await checkFrames(directory, verified.frames, request.preview);
  return { statusType: 'Verified', sourceSha256, material, candidateSha256, changed, frames, ...scope(verified.materialObjects) };
}

/** Accepts trusted local, self-contained projects. Only the new directory belongs to this run. */
export async function runMaterialRevision(options) {
  const evidence = { processes: {}, reports: {} };
  let resultPath;
  let summary;
  try {
    const request = requestFor(options);
    const project = resolve(options.projectPath);
    const directory = resolve(options.outputDirectory);
    check(project.toLowerCase().endsWith('.blend') && lstatSync(project).isFile(),
      'InvalidProject', 'Expected a regular .blend file');
    try {
      mkdirSync(directory);
    } catch (error) {
      check(error.code !== 'EEXIST', 'OutputExists', 'Output directory already exists');
      throw error;
    }
    resultPath = join(directory, 'result.json');
    const requestPath = join(directory, 'request.json');
    writeFileSync(requestPath, JSON.stringify(request) + '\n', { flag: 'wx' });
    evidence.material = request.material;
    evidence.requestSha256 = await sha256File(requestPath);
    evidence.sourceSha256 = await sha256File(project);
    check(!request.changes || evidence.sourceSha256 === request.sourceSha256,
      'SourceMismatch', 'Project digest differs from sourceSha256');
    const tool = detectBlenderBinary({ binaryPath: options.blenderPath ?? process.env.MAHO_BLENDER_BIN });
    check(tool.statusType === 'Found', 'ToolMissing', tool.diagnostics[0]?.message);
    const executablePath = resolve(tool.binaryPath);
    evidence.blenderSha256 = await sha256File(executablePath);
    evidence.scriptSha256 = await sha256File(scriptPath);
    evidence.frameScriptSha256 = await sha256File(frameScriptPath);
    evidence.evidenceScriptSha256 = await sha256File(evidenceScriptPath);
    try {
      summary = await execute(project, request, { directory, executablePath, evidence });
    } finally {
      evidence.sourceAfterSha256 = await sha256File(project);
      check(evidence.sourceAfterSha256 === evidence.sourceSha256, 'SourceChanged', 'Input project changed during the run');
      check(await sha256File(requestPath) === evidence.requestSha256, 'RequestChanged', 'Request changed during the run');
      check(await sha256File(scriptPath) === evidence.scriptSha256 &&
        await sha256File(frameScriptPath) === evidence.frameScriptSha256 &&
        await sha256File(evidenceScriptPath) === evidence.evidenceScriptSha256,
      'ScriptChanged', 'Revision scripts changed during the run');
    }
  } catch (error) {
    summary = failure(error);
  }
  if (resultPath) {
    writeFileSync(resultPath, JSON.stringify({ ...evidence, ...summary }, null, 2) + '\n', { flag: 'wx' });
  }
  return summary;
}
