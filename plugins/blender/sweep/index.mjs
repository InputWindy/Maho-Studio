// Curve sweep plugin: plan in JavaScript, build in Blender, verify in a second process.
//
// The mechanism is the same three stage shape the native scene session uses, applied
// to one curve:
//
//   1. `planCurveSweep` computes everything that can be decided without a DCC: the
//      adaptive sample set, the rotation minimising frames, the rings, the repeated
//      member table and every degeneracy/self-intersection/seam diagnostic. A plan
//      that cannot be swept is refused here, before a process is started, and the
//      author's control points come back untouched.
//   2. `executeCurveSweep` writes the computed plan as a request document and runs
//      `build_sweep.py` in a fresh `--background --factory-startup
//      --disable-autoexec` Blender process. The Python side drives Blender with
//      `bpy` and `bmesh`: it builds the loft mesh, keeps the original control curve
//      as an editable object, links one shared member mesh across every placement
//      object and stamps `maho_placement_id`, `maho_arc_length` and `maho_curve_id`
//      on each member.
//   3. A *second* Blender process opens the saved bytes, measures the mesh it really
//      finds and writes a readback document. `verifySweepReadback` compares that
//      document against the plan. The builder's word is never the evidence.
//
// The process port is not reimplemented here: discovery, the argument vector with
// its three isolation flags, the fallback runner and the receipt normalisation all
// come from the C11 session plugin, which sits in the same plugin boundary.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';

import { canonicalize, canonicalDigest } from '../../../sdk/index.mjs';

import {
  buildBlenderCommand,
  createNodeProcessRunner,
  detectBlenderBinary,
  findMarker,
  normalizeProcessResult,
  sha256File,
} from '../session/process_port.mjs';

import {
  DEFAULT_TOLERANCES,
  SWEEP_ERROR_CODES,
  SWEEP_PLAN_VERSION,
  SWEEP_READBACK_VERSION,
  SweepPlanError,
  planCurveSweep,
  sweepPlanDigest,
  validateSweepPlan,
  verifySweepReadback,
} from './math_kernel.mjs';

export const SWEEP_REQUEST_VERSION = '1.0.0';
export const SWEEP_BUILD_FAILURE_MARKER = 'MAHO_SWEEP_FAILURE';
export const SWEEP_READBACK_MARKER = 'MAHO_SWEEP_READBACK';

const SCRIPT_DIRECTORY = join(import.meta.dirname, 'scripts');
const BUILD_SCRIPT = join(SCRIPT_DIRECTORY, 'build_sweep.py');
const READBACK_SCRIPT = join(SCRIPT_DIRECTORY, 'readback_sweep.py');
const DEFAULT_BUILD_TIMEOUT_MS = 900000;
const DEFAULT_READBACK_TIMEOUT_MS = 600000;
const BLEND_MAGIC = Object.freeze({ Blend: 'BLENDER', Zstd: '\u0028\u00b5\u002f\u00fd', Gzip: '\u001f\u008b' });

function diagnostic(code, message, severityType = 'Error') {
  return { code, severityType, message };
}

function emptyLossReport() {
  return {
    entries: [],
    missingPlacements: [],
    duplicatePlacementIds: [],
    unassertedDeclarationMembers: [],
  };
}

function ensureDirectory(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

function readJsonFile(path) {
  const text = readFileSync(path, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) return JSON.parse(text.slice(1));
  return JSON.parse(text);
}

function writeJsonFile(path, document) {
  ensureDirectory(dirname(path));
  writeFileSync(path, `${canonicalize(document)}\n`, { encoding: 'utf8' });
}

function fileBytesOf(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function blendFormatOf(path) {
  try {
    const header = readFileSync(path).subarray(0, 7);
    for (const [formatType, magic] of Object.entries(BLEND_MAGIC)) {
      if (header.toString('latin1').startsWith(magic)) return formatType;
    }
    return 'Unknown';
  } catch {
    return 'Unreadable';
  }
}

function stderrTail(stderr, limit = 1600) {
  const text = String(stderr ?? '').trim();
  return text.length <= limit ? text : text.slice(text.length - limit);
}

// ---------------------------------------------------------------------------------------------
// The request document
// ---------------------------------------------------------------------------------------------

/**
 * The document the Blender processes receive.
 *
 * Everything geometric is already decided by the kernel: the sample frames are the
 * ones the plan was verified against, and the Python side may not re-derive them.
 * What Python may choose is how to turn a frame plus a profile into vertices, and
 * the independent readback then measures the result of that choice.
 */
export function buildSweepRequest(planned, options) {
  if (planned.statusType !== 'Planned') {
    throw new SweepPlanError(SWEEP_ERROR_CODES.planSchema, 'plan', 'only a planned sweep can be sent to Blender');
  }
  return {
    requestVersion: SWEEP_REQUEST_VERSION,
    planVersion: SWEEP_PLAN_VERSION,
    readbackVersion: SWEEP_READBACK_VERSION,
    planDigest: planned.planDigest,
    buildId: options.buildId,
    targetPath: options.targetPath,
    curve: {
      curveId: planned.curveId,
      unitSystem: planned.unitSystem,
      scaleLength: planned.scaleLength,
      pathType: planned.pathType,
      closed: planned.closed,
      frameModeType: planned.frameModeType,
      controlPoints: planned.controlPoints,
      profile: {
        points: planned.profile.points,
        origin: planned.profile.origin,
        closed: planned.profile.closed,
        pointCount: planned.profile.pointCount,
        edgeCount: planned.profile.edgeCount,
      },
      samples: planned.samples.map((sample) => ({
        index: sample.index,
        segment: sample.segment,
        u: sample.u,
        arcLength: sample.arcLength,
        position: sample.position,
        tangent: sample.tangent,
        normal: sample.normal,
        binormal: sample.binormal,
      })),
      chordProbes: planned.chordProbes.map((entry) => ({ sampleIndex: entry.sampleIndex, positions: entry.positions })),
      placements: planned.placements.map((placement) => ({
        placementId: placement.placementId,
        index: placement.index,
        arcLength: placement.arcLength,
        requestedArcLength: placement.requestedArcLength,
        position: placement.position,
        matrixRows: placement.matrixRows,
        memberType: placement.memberType,
        memberSize: placement.memberSize,
      })),
      seam: {
        closed: planned.closed,
        positionGap: planned.seamReport.positionGap,
        tangentAngleJumpRad: planned.seamReport.tangentAngleJumpRad,
        startInterface: planned.seamReport.startInterface,
        endInterface: planned.seamReport.endInterface,
      },
      totals: {
        pathLength: planned.totals.pathLength,
        curveArcLength: planned.totals.curveArcLength,
        sampleCount: planned.totals.sampleCount,
        ringVertexCount: planned.totals.ringVertexCount,
        profileEdgeCount: planned.totals.profileEdgeCount,
        placementCount: planned.totals.placementCount,
      },
      tolerances: {
        chordTolerance: planned.tolerance.chordTolerance,
        profileDeviationTolerance: DEFAULT_TOLERANCES.profileDeviationTolerance,
        arcLengthRelativeTolerance: DEFAULT_TOLERANCES.arcLengthRelativeTolerance,
      },
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Process invocation
// ---------------------------------------------------------------------------------------------

async function invoke(runner, command, options) {
  const request = {
    roleType: command.roleType,
    executablePath: command.executablePath,
    argv: [...command.argv],
    shell: false,
    cwd: options.workingDirectory ?? command.workingDirectory ?? null,
    environment: options.environment ?? process.env,
    timeoutMs: options.timeoutMs,
    signal: options.signal ?? null,
  };
  let result;
  try {
    result = await runner(request);
  } catch (error) {
    return normalizeProcessResult({
      exitCode: null,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      spawnErrorCode: 'RunnerThrew',
    }, { roleType: command.roleType });
  }
  try {
    return normalizeProcessResult(result, { roleType: command.roleType });
  } catch (error) {
    return normalizeProcessResult({
      exitCode: null,
      stdout: '',
      stderr: `the runner answered an unusable receipt: ${error instanceof Error ? error.message : String(error)}`,
      spawnErrorCode: 'RunnerReceiptInvalid',
    }, { roleType: command.roleType });
  }
}

function detectionOf(options) {
  if (typeof options.blenderPath === 'string' && options.blenderPath.length > 0) {
    return {
      statusType: 'Found',
      code: 'ToolFound',
      binaryPath: options.blenderPath,
      binaryName: null,
      sourceType: 'ExplicitPath',
      searchedSourceTypes: ['ExplicitPath'],
      diagnostics: [],
    };
  }
  return detectBlenderBinary({ environment: options.environment });
}

function failureResult(statusType, code, message, extras = {}) {
  const lossReport = extras.lossReport ?? emptyLossReport();
  if (!lossReport.entries.some((entry) => entry.code === code)) {
    lossReport.entries.push({ code, severityType: 'Error', subjectType: extras.subjectType ?? 'Sweep', subject: extras.subject ?? 'sweep', message });
  }
  return {
    statusType,
    code,
    planDigest: extras.planDigest ?? null,
    plan: extras.plan ?? null,
    buildId: extras.buildId ?? null,
    targetPath: extras.targetPath ?? null,
    requestPath: extras.requestPath ?? null,
    readbackPath: extras.readbackPath ?? null,
    buildSummary: extras.buildSummary ?? null,
    readback: extras.readback ?? null,
    verification: extras.verification ?? null,
    lossReport,
    diagnostics: extras.diagnostics ?? [diagnostic(code, message)],
    commands: extras.commands ?? [],
    processResults: extras.processResults ?? [],
    blenderDetection: extras.blenderDetection ?? null,
    durationMs: extras.durationMs ?? 0,
  };
}

/**
 * Plan, build and independently read back one swept curve.
 *
 * `statusType` is `Produced` only when the build process, the readback process and
 * the declarative comparison all agree. `Unavailable` means no Blender executable
 * was found; `Failed` carries the loss report, including a plan refusal, which is
 * reported before any process is started.
 */
export async function executeCurveSweep(options = {}) {
  const startedAt = Date.now();
  const startedAtUtc = new Date().toISOString();
  if (typeof options.outputDirectory !== 'string' || !isAbsolute(options.outputDirectory)) {
    throw new TypeError('executeCurveSweep needs an absolute outputDirectory');
  }
  const runner = options.runner ?? createNodeProcessRunner();
  const commands = [];
  const processResults = [];

  let planned;
  try {
    planned = planCurveSweep(options.plan);
  } catch (error) {
    const code = error instanceof SweepPlanError ? error.code : SWEEP_ERROR_CODES.planSchema;
    return failureResult('Failed', code, error instanceof Error ? error.message : String(error), {
      subjectType: 'Plan',
      diagnostics: [diagnostic(code, error instanceof Error ? error.message : String(error))],
      durationMs: Date.now() - startedAt,
    });
  }
  const planDigest = planned.planDigest;

  if (planned.statusType !== 'Planned') {
    // The plan is refusable evidence in its own right: report every invalid segment
    // and every diagnostic, and start no process.
    return failureResult('Failed', planned.code, `the sweep plan was refused: ${planned.diagnostics[0]?.message ?? planned.code}`, {
      planDigest,
      plan: planned,
      subjectType: 'Plan',
      lossReport: planned.lossReport,
      diagnostics: planned.diagnostics,
      durationMs: Date.now() - startedAt,
    });
  }
  if (options.planDigest !== undefined && options.planDigest !== null && options.planDigest !== planDigest) {
    return failureResult('Failed', 'SweepPlanProvenanceMismatch', 'the plan does not hash to the digest the caller pinned', {
      planDigest,
      plan: planned,
      subjectType: 'Plan',
      durationMs: Date.now() - startedAt,
    });
  }

  const detection = detectionOf(options);
  if (detection.statusType !== 'Found') {
    const message = detection.diagnostics[0]?.message ?? 'no Blender executable is available';
    return failureResult('Unavailable', 'ToolMissing', message, {
      planDigest,
      plan: planned,
      subjectType: 'Tool',
      diagnostics: detection.diagnostics.length > 0 ? detection.diagnostics : [diagnostic('ToolMissing', message)],
      blenderDetection: detection,
      durationMs: Date.now() - startedAt,
    });
  }

  const outputDirectory = options.outputDirectory;
  ensureDirectory(outputDirectory);
  const targetPath = join(outputDirectory, options.outputFileName ?? 'sweep.blend');
  const requestPath = join(outputDirectory, 'sweep-request.json');
  const summaryPath = join(outputDirectory, 'build-summary.json');
  const readbackPath = join(outputDirectory, 'sweep-readback.json');
  const buildId = `sweep-${planDigest.slice('sha256:'.length, 'sha256:'.length + 12)}`;

  const request = buildSweepRequest(planned, { buildId, targetPath });
  writeJsonFile(requestPath, request);
  rmSync(summaryPath, { force: true });
  rmSync(readbackPath, { force: true });

  const buildCommand = buildBlenderCommand({
    roleType: 'Build',
    blenderPath: detection.binaryPath,
    scriptPath: BUILD_SCRIPT,
    arguments: [requestPath, summaryPath],
    workingDirectory: outputDirectory,
  });
  commands.push({ roleType: buildCommand.roleType, executablePath: buildCommand.executablePath, argv: [...buildCommand.argv], shell: buildCommand.shell });
  const buildResult = await invoke(runner, buildCommand, {
    workingDirectory: outputDirectory,
    environment: options.environment,
    timeoutMs: options.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS,
    signal: options.signal ?? null,
  });
  processResults.push({ ...buildResult, roleType: 'Build' });

  let buildSummary = null;
  if (existsSync(summaryPath)) {
    try {
      buildSummary = readJsonFile(summaryPath);
    } catch {
      buildSummary = null;
    }
  }
  const failureMarker = findMarker(buildResult.stdout, SWEEP_BUILD_FAILURE_MARKER);

  const baseExtras = {
    planDigest,
    plan: planned,
    buildId,
    targetPath,
    requestPath,
    readbackPath,
    buildSummary,
    commands,
    processResults,
    blenderDetection: detection,
  };

  if (buildResult.cancelled) {
    return failureResult('Cancelled', 'Cancelled', 'the sweep build process was cancelled', { ...baseExtras, durationMs: Date.now() - startedAt });
  }
  if (buildResult.timedOut) {
    return failureResult('Failed', 'BuildTimeout', `the sweep build process exceeded its ${String(options.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS)} ms budget`, {
      ...baseExtras,
      durationMs: Date.now() - startedAt,
    });
  }
  if (buildResult.exitCode !== 0 || buildSummary === null || buildSummary.statusType !== 'Built') {
    const errorType =
      (buildSummary !== null && typeof buildSummary.errorType === 'string' && buildSummary.errorType) ||
      (failureMarker !== null && typeof failureMarker.errorType === 'string' && failureMarker.errorType) ||
      'SweepBuildFailed';
    const message =
      buildSummary?.diagnostics?.[0]?.message ??
      `the sweep build process exited ${String(buildResult.exitCode)}: ${stderrTail(buildResult.stderr)}`;
    return failureResult('Failed', errorType, message, {
      ...baseExtras,
      subjectType: 'Build',
      subject: buildSummary?.stage ?? 'build',
      diagnostics: [diagnostic(errorType, message)],
      durationMs: Date.now() - startedAt,
    });
  }

  const targetBytes = fileBytesOf(targetPath);
  const targetSha256 = await sha256File(targetPath);
  if (buildSummary.targetSha256 !== targetSha256 || buildSummary.planDigest !== planDigest) {
    return failureResult('Failed', 'BuildSummaryMismatch', 'the build summary reports a digest the saved project does not have', {
      ...baseExtras,
      targetPath,
      subjectType: 'Project',
      subject: targetPath,
      durationMs: Date.now() - startedAt,
    });
  }
  if (blendFormatOf(targetPath) === 'Unknown' || blendFormatOf(targetPath) === 'Unreadable') {
    return failureResult('Failed', 'CorruptBlendFile', 'the saved file does not carry a Blender, zstd or gzip header', {
      ...baseExtras,
      subjectType: 'Project',
      subject: targetPath,
      durationMs: Date.now() - startedAt,
    });
  }

  // The readback is a second process opening the saved bytes with automatic script
  // execution disabled: it cannot see anything the build process kept in memory.
  const readbackCommand = buildBlenderCommand({
    roleType: 'Readback',
    blenderPath: detection.binaryPath,
    scriptPath: READBACK_SCRIPT,
    blendPath: targetPath,
    arguments: [requestPath, readbackPath],
    workingDirectory: outputDirectory,
  });
  commands.push({ roleType: readbackCommand.roleType, executablePath: readbackCommand.executablePath, argv: [...readbackCommand.argv], shell: readbackCommand.shell });
  const readbackResult = await invoke(runner, readbackCommand, {
    workingDirectory: outputDirectory,
    environment: options.environment,
    timeoutMs: options.readbackTimeoutMs ?? DEFAULT_READBACK_TIMEOUT_MS,
    signal: options.signal ?? null,
  });
  processResults.push({ ...readbackResult, roleType: 'Readback' });

  let readback = null;
  try {
    if (existsSync(readbackPath)) readback = readJsonFile(readbackPath);
  } catch {
    readback = null;
  }
  const readbackMarker = findMarker(readbackResult.stdout, SWEEP_READBACK_MARKER);

  if (readbackResult.cancelled) {
    return failureResult('Cancelled', 'Cancelled', 'the sweep readback process was cancelled', { ...baseExtras, readback, durationMs: Date.now() - startedAt });
  }
  if (readbackResult.timedOut) {
    return failureResult('Failed', 'ReadbackTimeout', `the sweep readback process exceeded its ${String(options.readbackTimeoutMs ?? DEFAULT_READBACK_TIMEOUT_MS)} ms budget`, {
      ...baseExtras,
      readback,
      durationMs: Date.now() - startedAt,
    });
  }
  if (readback === null) {
    const markerError = readbackMarker?.errorType ?? 'ReadbackDocumentMissing';
    const message = readbackMarker?.message ?? `the readback process exited ${String(readbackResult.exitCode)} without a document: ${stderrTail(readbackResult.stderr)}`;
    return failureResult('Failed', markerError, message, {
      ...baseExtras,
      readback,
      subjectType: 'Project',
      subject: targetPath,
      durationMs: Date.now() - startedAt,
    });
  }
  if (readback.statusType !== 'Read') {
    return failureResult('Failed', readback.errorType ?? 'ReadbackFailed', readback.diagnostics?.[0]?.message ?? 'the readback refused the project', {
      ...baseExtras,
      readback,
      subjectType: 'Project',
      subject: targetPath,
      durationMs: Date.now() - startedAt,
    });
  }

  const openedPath = typeof readback.filePath === 'string' ? resolvePath(readback.filePath) : null;
  if (openedPath === null || openedPath.toLowerCase() !== resolvePath(targetPath).toLowerCase()) {
    return failureResult('Failed', 'BlendPathMismatch', `the readback process opened ${String(readback.filePath)} instead of the built project`, {
      ...baseExtras,
      readback,
      subjectType: 'Project',
      subject: targetPath,
      durationMs: Date.now() - startedAt,
    });
  }
  if (readback.fileSha256 !== targetSha256) {
    return failureResult('Failed', 'BlendContentMismatch', 'the opened bytes are not the bytes the build reported', {
      ...baseExtras,
      readback,
      subjectType: 'Project',
      subject: targetPath,
      durationMs: Date.now() - startedAt,
    });
  }

  const verification = verifySweepReadback(readback, {
    plan: planned,
    tolerances: options.tolerances,
  });
  verification.verifiedAtUtc = new Date().toISOString();
  const produced = verification.statusType === 'Verified';
  return {
    statusType: produced ? 'Produced' : 'Failed',
    code: produced ? 'Verified' : 'VerificationFailed',
    planDigest,
    plan: planned,
    buildId,
    targetPath,
    targetBytes,
    targetSha256,
    targetSha256Verified: true,
    fileFormatType: blendFormatOf(targetPath),
    requestPath,
    readbackPath,
    buildSummary,
    readback,
    verification,
    lossReport: verification.lossReport,
    diagnostics: produced
      ? []
      : verification.lossReport.entries
        .filter((entry) => entry.severityType === 'Error')
        .map((entry) => diagnostic(entry.code, `${entry.subject}: ${entry.message}`)),
    failedCodes: [...new Set(verification.lossReport.entries.filter((entry) => entry.severityType === 'Error').map((entry) => entry.code))],
    commands,
    processResults,
    blenderDetection: detection,
    startedAtUtc,
    completedAtUtc: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
  };
}

/** Read a saved sweep project back in its own Blender process, without building. */
export async function readbackCurveSweep(options = {}) {
  const startedAt = Date.now();
  if (typeof options.blendPath !== 'string' || !isAbsolute(options.blendPath)) {
    throw new TypeError('readbackCurveSweep needs an absolute blendPath');
  }
  if (typeof options.requestPath !== 'string' || !isAbsolute(options.requestPath)) {
    throw new TypeError('readbackCurveSweep needs the absolute path of the sweep request');
  }
  const readbackPath = options.readbackPath ?? `${options.blendPath}.readback.json`;
  if (!isAbsolute(readbackPath)) throw new TypeError('readbackCurveSweep needs an absolute readbackPath');
  const detection = detectionOf(options);
  if (detection.statusType !== 'Found') {
    return {
      statusType: 'Unavailable',
      code: 'ToolMissing',
      readback: null,
      readbackPath,
      diagnostics: detection.diagnostics,
      processResult: null,
      command: null,
      blenderDetection: detection,
      durationMs: Date.now() - startedAt,
    };
  }
  const runner = options.runner ?? createNodeProcessRunner();
  rmSync(readbackPath, { force: true });
  const command = buildBlenderCommand({
    roleType: 'Readback',
    blenderPath: detection.binaryPath,
    scriptPath: READBACK_SCRIPT,
    blendPath: options.blendPath,
    arguments: [options.requestPath, readbackPath],
  });
  const result = await invoke(runner, command, {
    environment: options.environment,
    timeoutMs: options.timeoutMs ?? DEFAULT_READBACK_TIMEOUT_MS,
    signal: options.signal ?? null,
  });
  let readback = null;
  try {
    if (existsSync(readbackPath)) readback = readJsonFile(readbackPath);
  } catch {
    readback = null;
  }
  const statusType = readback !== null && readback.statusType === 'Read' ? 'Readable' : 'Failed';
  return {
    statusType,
    code: readback !== null && readback.statusType === 'Read' ? 'Read' : (readback?.errorType ?? 'ReadbackFailed'),
    readback,
    readbackPath,
    diagnostics: readback?.diagnostics ?? [],
    processResult: result,
    command,
    blenderDetection: detection,
    durationMs: Date.now() - startedAt,
  };
}

export {
  DEFAULT_TOLERANCES,
  SWEEP_ERROR_CODES,
  SWEEP_PLAN_VERSION,
  SWEEP_READBACK_VERSION,
  SweepPlanError,
  planCurveSweep,
  sweepPlanDigest,
  validateSweepPlan,
  verifySweepReadback,
  detectBlenderBinary,
  sha256File,
};

export {
  ALIGNMENT_TYPES,
  CLOSED_TWIST_CORRECTION_TYPES,
  FRAME_MODE_TYPES,
  MEMBER_TYPES,
  PATH_TYPES,
  UNIT_SYSTEMS,
  buildArcLengthTable,
  computeCurvature,
  computeFrames,
  computePlacementSchedule,
  createPathEvaluator,
  detectSelfIntersection,
  distancePointToSegment,
  doubleReflectionStep,
  flattenPath,
  measureProfileDeviation,
  newellNormal,
  parameterAtArcLength,
  placementIdOf,
  segmentSegmentDistance,
  trianglesIntersect,
} from './math_kernel.mjs';

export { canonicalDigest };
