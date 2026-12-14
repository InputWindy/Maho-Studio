// The process port between the coverage layer and a real Blender installation.
//
// Nothing here imports another plugin or the host control plane: the plugin owns
// its own discovery, its own argument vector and its own fallback runner, exactly
// the way a project host would inject a stronger one later. The contract with the
// Python script is a pair of JSON files and a marker line, so a managed runner
// only has to report an exit code and the captured streams.
//
// Two stages, because a real scene can only be sampled after its geometry has
// been measured:
//
//   Inventory  opens the `.blend` once, hashes the measurable scene (world
//              triangles of every render-visible mesh plus every camera's
//              optics), and returns the target geometry and camera poses;
//   Measure    receives the sample points the pure kernel generated from that
//              geometry, casts one real Blender `BVHTree.ray_cast` per sample,
//              and returns the per-sample outcome.
//
// The scene revision digest is computed from the real scene, never taken from
// the request: an observation is only evidence if its recorded digest equals the
// digest the measurement process just computed. A caller that supplies a
// different digest gets `SceneRevisionMismatch` instead of a coverage verdict.
//
// The Python process is always started with `--background --factory-startup
// --disable-autoexec --python-exit-code 3`; the flags are injected here, once,
// and no caller can drop or reorder them.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  COVERAGE_SCHEMA_VERSION,
  FAILURE_CODES,
  computeCoveragePolicyDigest,
  computeCoverageRequestDigest,
  computeCameraPoseDigest,
  normalizeCoverageRequest,
} from './schema.mjs';
import {
  buildMeasurementDocument,
  createCameraBasis,
  evaluateCoverage,
  projectPointsToImage,
  sampleSurfacePoints,
} from './visibility_kernel.mjs';

export const COVERAGE_ROLE_TYPES = Object.freeze(['Inventory', 'Measure']);
export const REQUIRED_BLENDER_FLAGS = Object.freeze(['--background', '--factory-startup', '--disable-autoexec']);
export const BLENDER_PYTHON_EXIT_CODE = '3';
export const BLENDER_LOGICAL_ID = 'blender';
export const MEASUREMENT_SCRIPT_FILE_NAME = 'measure_blend_coverage.py';

const EXECUTABLE_NAMES = Object.freeze({
  win32: Object.freeze(['blender.exe', 'blender-launcher.exe']),
  darwin: Object.freeze(['Blender', 'blender']),
  linux: Object.freeze(['blender']),
});

export class CoverageProcessError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = 'CoverageProcessError';
    this.code = code;
  }
}

function isFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(directory) {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

function candidateInDirectory(directory, platform) {
  const names = EXECUTABLE_NAMES[platform] ?? EXECUTABLE_NAMES.linux;
  for (const name of names) {
    const direct = path.join(directory, name);
    if (isFile(direct)) return direct;
  }
  let children;
  try {
    children = readdirSync(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  const sorted = [...children].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  for (const child of sorted) {
    if (!child.isDirectory()) continue;
    const nested = path.join(directory, child.name);
    for (const name of names) {
      const candidate = path.join(nested, name);
      if (isFile(candidate)) return candidate;
    }
    const bundle = path.join(nested, 'Contents', 'MacOS', 'Blender');
    if (isFile(bundle)) return bundle;
  }
  return null;
}

function splitSearchPath(value, platform) {
  if (typeof value !== 'string' || value.length === 0) return [];
  return value
    .split(platform === 'win32' ? path.delimiter : ':')
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter((entry) => entry.length > 0);
}

/**
 * Find a Blender executable.
 *
 * Order: explicit `binaryPath`, `MAHO_BLENDER_BIN`, `MAHO_BLENDER_DIR`,
 * `MAHO_PROBE_EXTRA_PATHS`, then `PATH`. A missing tool returns `ToolMissing`
 * with the sources that were searched instead of an empty string, so a caller can
 * tell "not installed" from "installed but not run".
 */
export function detectBlenderBinary(options = {}) {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const searchedSourceTypes = [];
  const attempts = [];
  const trySource = (sourceType, locate) => {
    searchedSourceTypes.push(sourceType);
    try {
      const found = locate();
      if (found !== null && found !== undefined) attempts.push({ sourceType, binaryPath: found });
    } catch {
      // A source that cannot be read simply does not answer.
    }
  };
  if (typeof options.binaryPath === 'string' && options.binaryPath.length > 0) {
    trySource('ExplicitPath', () => (path.isAbsolute(options.binaryPath) && isFile(options.binaryPath) ? options.binaryPath : null));
  }
  const binaryEnvironment = environment.MAHO_BLENDER_BIN;
  if (typeof binaryEnvironment === 'string' && binaryEnvironment.trim().length > 0) {
    trySource('BinaryEnvironment', () => {
      const candidate = binaryEnvironment.trim();
      return path.isAbsolute(candidate) && isFile(candidate) ? candidate : null;
    });
  }
  const directoryEnvironment = environment.MAHO_BLENDER_DIR;
  if (typeof directoryEnvironment === 'string' && directoryEnvironment.trim().length > 0) {
    trySource('DirectoryEnvironment', () => {
      const directory = directoryEnvironment.trim();
      return isDirectory(directory) ? candidateInDirectory(directory, platform) : null;
    });
  }
  const extraSearch = environment.MAHO_PROBE_EXTRA_PATHS ?? options.extraSearchPaths ?? '';
  const extraDirectories = splitSearchPath(extraSearch, platform);
  if (extraDirectories.length > 0) {
    trySource('ProbeSearchPath', () => {
      for (const directory of extraDirectories) {
        const found = candidateInDirectory(directory, platform);
        if (found !== null) return found;
      }
      return null;
    });
  }
  const pathValue = environment.PATH ?? environment.Path ?? '';
  if (typeof pathValue === 'string' && pathValue.length > 0) {
    trySource('PathEnvironment', () => {
      for (const directory of splitSearchPath(pathValue, platform)) {
        const found = candidateInDirectory(directory, platform);
        if (found !== null) return found;
      }
      return null;
    });
  }
  if (attempts.length === 0) {
    return {
      statusType: 'Missing',
      code: 'ToolMissing',
      logicalId: BLENDER_LOGICAL_ID,
      binaryPath: null,
      binaryName: null,
      sourceType: null,
      searchedSourceTypes,
      diagnostics: [
        {
          code: 'ToolMissing',
          severityType: 'Error',
          message:
            'No Blender executable was found through MAHO_BLENDER_BIN, MAHO_BLENDER_DIR, MAHO_PROBE_EXTRA_PATHS or PATH; ' +
            'the real scene cannot be measured on this machine',
        },
      ],
    };
  }
  const hit = attempts[0];
  return {
    statusType: 'Found',
    code: 'ToolFound',
    logicalId: BLENDER_LOGICAL_ID,
    binaryPath: hit.binaryPath,
    binaryName: path.basename(hit.binaryPath),
    sourceType: hit.sourceType,
    searchedSourceTypes,
    diagnostics: [],
  };
}

/**
 * Assemble one Blender invocation.
 *
 * The three isolation flags and `--python-exit-code` come from the frozen
 * constants above; a caller supplies only paths. The result is an argument array
 * with `shell: false`, so a project directory containing spaces or non-ASCII
 * segments needs no quoting.
 */
export function buildCoverageCommand(options) {
  const roleType = options.roleType;
  if (!COVERAGE_ROLE_TYPES.includes(roleType)) {
    throw new CoverageProcessError('CommandRole', `roleType must be one of ${COVERAGE_ROLE_TYPES.join(', ')}`);
  }
  const executablePath = options.blenderPath;
  if (typeof executablePath !== 'string' || !path.isAbsolute(executablePath)) {
    throw new CoverageProcessError('CommandExecutable', 'the Blender executable must be an absolute path');
  }
  const scriptPath = options.scriptPath;
  if (typeof scriptPath !== 'string' || !path.isAbsolute(scriptPath)) {
    throw new CoverageProcessError('CommandScript', 'the measurement script must be an absolute path');
  }
  for (const [key, value] of [
    ['requestPath', options.requestPath],
    ['resultPath', options.resultPath],
  ]) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) {
      throw new CoverageProcessError('CommandFile', `${key} must be an absolute path`);
    }
  }
  return Object.freeze({
    roleType,
    executablePath,
    argv: Object.freeze([
      ...REQUIRED_BLENDER_FLAGS,
      '--python-exit-code',
      BLENDER_PYTHON_EXIT_CODE,
      '--python',
      scriptPath,
      '--',
      options.requestPath,
      options.resultPath,
    ]),
    shell: false,
    workingDirectory: null,
  });
}

// ---------------------------------------------------------------------------------------------
// Process execution
// ---------------------------------------------------------------------------------------------

const DEFAULT_CAPTURE_LIMIT_BYTES = 8 * 1024 * 1024;

/** Spawn one process and settle with its streams, exit code and duration. */
export function createNodeProcessRunner(options = {}) {
  const captureLimitBytes = options.captureLimitBytes ?? DEFAULT_CAPTURE_LIMIT_BYTES;
  return function runWithNode(request) {
    if (request === null || typeof request !== 'object') throw new CoverageProcessError('RunnerRequest', 'the runner expects a request object');
    if (request.shell !== undefined && request.shell !== false) throw new CoverageProcessError('RunnerShell', 'the runner never starts a shell');
    if (typeof request.executablePath !== 'string' || !path.isAbsolute(request.executablePath)) {
      throw new CoverageProcessError('RunnerExecutable', 'the executable must be an absolute path');
    }
    if (!Array.isArray(request.argv) || request.argv.some((entry) => typeof entry !== 'string')) {
      throw new CoverageProcessError('RunnerArguments', 'the argument vector must be an array of strings');
    }
    const timeoutMs = request.timeoutMs ?? options.timeoutMs ?? 600000;
    return new Promise((settle) => {
      const startedAt = Date.now();
      let child;
      try {
        child = spawn(request.executablePath, request.argv, {
          cwd: request.cwd ?? undefined,
          env: request.environment ?? process.env,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        settle({
          exitCode: null,
          signalType: null,
          stdout: '',
          stderr: String(error && error.message),
          durationMs: Date.now() - startedAt,
          timedOut: false,
          spawnErrorCode: error && error.code ? String(error.code) : 'SpawnFailed',
          captureTruncated: false,
        });
        return;
      }
      const stdout = [];
      const stderr = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let captureTruncated = false;
      let settled = false;
      let timedOut = false;
      let timer = null;
      const append = (bucket, chunk, isStdout) => {
        const size = chunk.length;
        if (isStdout) {
          stdoutBytes += size;
          if (stdoutBytes <= captureLimitBytes) stdout.push(chunk);
          else captureTruncated = true;
        } else {
          stderrBytes += size;
          if (stderrBytes <= captureLimitBytes) stderr.push(chunk);
          else captureTruncated = true;
        }
      };
      child.stdout?.on('data', (chunk) => append(stdout, chunk, true));
      child.stderr?.on('data', (chunk) => append(stderr, chunk, false));
      const finish = (exitCode, signalType) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        settle({
          exitCode: exitCode ?? null,
          signalType: signalType ?? null,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
          durationMs: Date.now() - startedAt,
          timedOut,
          spawnErrorCode: null,
          captureTruncated,
        });
      };
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        settle({
          exitCode: null,
          signalType: null,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: String(error && error.message),
          durationMs: Date.now() - startedAt,
          timedOut,
          spawnErrorCode: error && error.code ? String(error.code) : 'SpawnFailed',
          captureTruncated,
        });
      });
      child.on('close', (exitCode, signalType) => finish(exitCode, signalType));
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
  };
}

export function sha256File(filePath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const digest = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', rejectPromise);
    stream.on('data', (chunk) => digest.update(chunk));
    stream.on('end', () => resolvePromise(`sha256:${digest.digest('hex')}`));
  });
}

function readResultFile(resultPath) {
  const text = readFileSync(resultPath, 'utf8');
  if (text.includes('\r')) {
    throw new CoverageProcessError('ResultEncoding', 'the measurement result contains carriage returns');
  }
  return JSON.parse(text);
}

function stderrTail(result) {
  const lines = String(result.stderr ?? '')
    .trim()
    .split('\n')
    .slice(-6)
    .join(' | ');
  return lines.length > 1200 ? lines.slice(-1200) : lines;
}

function receipt(stageType, command, result) {
  return {
    stageType,
    roleType: command.roleType,
    exitCode: result.exitCode,
    signalType: result.signalType,
    durationMs: result.durationMs,
    timedOut: result.timedOut,
    captureTruncated: result.captureTruncated,
    stdoutBytes: Buffer.byteLength(result.stdout ?? '', 'utf8'),
    stderrTail: stderrTail(result),
    spawnErrorCode: result.spawnErrorCode ?? null,
  };
}

// ---------------------------------------------------------------------------------------------
// Document assembly
// ---------------------------------------------------------------------------------------------

function emptyDocument({ request, statusType, code, failures, checks = [], extra = {} }) {
  const requestDigest = computeCoverageRequestDigest(request);
  return {
    measurementVersion: COVERAGE_SCHEMA_VERSION,
    measurementModeType: 'BlenderProcess',
    measurementStatusType: statusType,
    code,
    requestName: request.requestName,
    sceneRevisionDigest: request.sceneRevisionDigest,
    requestDigest,
    coveragePolicyDigest: computeCoveragePolicyDigest(request.coveragePolicy),
    minimumObservationCount: request.coveragePolicy.minimumObservationCount,
    minimumAngularSeparationDegrees: request.coveragePolicy.minimumAngularSeparationDegrees,
    validObservationCount: 0,
    staleObservationCount: 0,
    invalidObservationCount: 0,
    distinctViewCount: 0,
    uncoveredRegionTypes: [],
    targets: [],
    observations: [],
    sampleSetDigests: [],
    targetSampleCounts: {},
    failures,
    checks,
    processResults: [],
    commands: [],
    blenderVersion: null,
    sourceBaseline: null,
    durationMs: null,
    warnings: [],
    coverageStatusType: 'Uncovered',
    ...extra,
  };
}

// ---------------------------------------------------------------------------------------------
// The Blender backed entry point
// ---------------------------------------------------------------------------------------------

function targetTrianglesFromInventory(inventoryTarget) {
  return inventoryTarget.triangles.map((coordinates) => ({
    objectName: inventoryTarget.objectName,
    a: [coordinates[0], coordinates[1], coordinates[2]],
    b: [coordinates[3], coordinates[4], coordinates[5]],
    c: [coordinates[6], coordinates[7], coordinates[8]],
  }));
}

function outcomeArraysFromScript(scriptOutcomes, targetId) {
  const targetOutcome = scriptOutcomes.find((entry) => entry.targetId === targetId);
  if (!targetOutcome) return [];
  const outcomes = [];
  for (let index = 0; index < targetOutcome.statusTypes.length; index += 1) {
    outcomes.push({
      sampleIndex: index,
      statusType: targetOutcome.statusTypes[index],
      firstHitObject: targetOutcome.firstHitObjects[index],
      firstHitDistance: targetOutcome.firstHitDistances[index],
      targetDistance: targetOutcome.targetDistances[index],
    });
  }
  return outcomes;
}

function verifyFrameEvidence(observation) {
  if (observation.framePath === null && observation.renderedFrameSha256 === null) {
    return { statusType: 'NotVerified', code: null, message: null };
  }
  if (observation.framePath === null) {
    return { statusType: 'NotVerified', code: null, message: null };
  }
  if (!existsSync(observation.framePath)) {
    return {
      statusType: 'Mismatch',
      code: FAILURE_CODES.frameEvidenceMissing,
      message: `the recorded frame ${observation.framePath} does not exist`,
    };
  }
  const digest = `sha256:${createHash('sha256').update(readFileSync(observation.framePath)).digest('hex')}`;
  if (observation.renderedFrameSha256 !== null && digest !== observation.renderedFrameSha256) {
    return {
      statusType: 'Mismatch',
      code: FAILURE_CODES.frameEvidenceMismatch,
      message: 'the frame bytes on disk do not hash to the recorded digest',
    };
  }
  return { statusType: 'Verified', code: null, message: null };
}

/**
 * Measure coverage inside a real `.blend`.
 *
 * `request.sceneRevisionDigest` may be `null`: the inventory stage hashes the
 * scene and the measurement adopts that digest. A non-null digest that does not
 * match the file stops the run with `SceneRevisionMismatch`; a coverage verdict
 * is never produced for an observation whose revision is unknown.
 *
 * When no Blender is reachable the result is `Unavailable` / `ToolMissing`: no
 * directory is created, no process is started and no verdict is invented.
 */
export async function measureBlenderCoverage(options = {}) {
  const request = normalizeCoverageRequest(options.request, { allowMeasuredSceneRevision: true });
  const blendPath = options.blendPath;
  if (typeof blendPath !== 'string' || blendPath.length === 0) {
    throw new CoverageProcessError('CoverageBlend', 'measureBlenderCoverage needs the absolute path of a .blend file');
  }
  if (!path.isAbsolute(blendPath) || !blendPath.toLowerCase().endsWith('.blend')) {
    throw new CoverageProcessError('CoverageBlend', 'the .blend path must be absolute and end with .blend');
  }
  const environment = options.environment ?? process.env;
  const detection = detectBlenderBinary({ environment, platform: options.platform, binaryPath: options.blenderPath });
  if (detection.statusType === 'Missing') {
    return emptyDocument({
      request,
      statusType: 'Unavailable',
      code: 'ToolMissing',
      failures: [
        {
          code: FAILURE_CODES.toolMissing,
          severityType: 'Error',
          subjectType: 'Tool',
          subject: 'blender',
          message: detection.diagnostics[0].message,
        },
      ],
      extra: { searchedSourceTypes: detection.searchedSourceTypes },
    });
  }
  const blenderPath = detection.binaryPath;
  const runner = options.runner ?? createNodeProcessRunner({ timeoutMs: options.timeoutMs ?? 600000 });
  const scriptPath = path.join(import.meta.dirname, 'scripts', MEASUREMENT_SCRIPT_FILE_NAME);
  const startedAt = Date.now();
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'maho coverage '));
  const inventoryRequestPath = path.join(workspace, 'inventory-request.json');
  const inventoryResultPath = path.join(workspace, 'inventory-result.json');
  const measureRequestPath = path.join(workspace, 'measure-request.json');
  const measureResultPath = path.join(workspace, 'measure-result.json');
  const processResults = [];
  const commands = [];
  const sha256Before = await sha256File(blendPath);
  try {
    writeFileSync(
      inventoryRequestPath,
      JSON.stringify(
        {
          stageType: 'Inventory',
          blendPath,
          includeHiddenObjects: options.includeHiddenObjects === true,
          includeTargetTriangles: true,
          targets: request.targets.map((target) => ({ targetId: target.targetId, objectName: target.objectName })),
        },
        null,
        2,
      ),
      'utf8',
    );
    const inventoryCommand = buildCoverageCommand({
      roleType: 'Inventory',
      blenderPath,
      scriptPath,
      requestPath: inventoryRequestPath,
      resultPath: inventoryResultPath,
    });
    commands.push({ ...inventoryCommand, argv: [...inventoryCommand.argv] });
    const inventoryProcess = await runner({
      roleType: 'Inventory',
      executablePath: inventoryCommand.executablePath,
      argv: [...inventoryCommand.argv],
      shell: false,
      timeoutMs: options.timeoutMs ?? 600000,
      environment,
    });
    processResults.push(receipt('Inventory', inventoryCommand, inventoryProcess));
    if (inventoryProcess.exitCode !== 0 || inventoryProcess.timedOut) {
      return emptyDocument({
        request,
        statusType: 'Failed',
        code: FAILURE_CODES.processFailed,
        failures: [
          {
            code: FAILURE_CODES.processFailed,
            severityType: 'Error',
            subjectType: 'Process',
            subject: 'Inventory',
            message: `the Blender inventory process exited ${String(inventoryProcess.exitCode)}: ${stderrTail(inventoryProcess)}`,
          },
        ],
        extra: {
          processResults,
          commands,
          sourceBaseline: { blendPath, sha256Before, sha256After: sha256Before, bytesUnchanged: existsSync(blendPath) },
        },
      });
    }
    if (!existsSync(inventoryResultPath)) {
      return emptyDocument({
        request,
        statusType: 'Failed',
        code: FAILURE_CODES.processFailed,
        failures: [
          {
            code: FAILURE_CODES.processFailed,
            severityType: 'Error',
            subjectType: 'Process',
            subject: 'Inventory',
            message: 'the Blender inventory process wrote no result file',
          },
        ],
        extra: { processResults, commands },
      });
    }
    const inventory = readResultFile(inventoryResultPath);
    if (inventory.sceneRevisionDigest === null || typeof inventory.sceneRevisionDigest !== 'string') {
      return emptyDocument({
        request,
        statusType: 'Failed',
        code: FAILURE_CODES.measurementInvalid,
        failures: [
          {
            code: FAILURE_CODES.measurementInvalid,
            severityType: 'Error',
            subjectType: 'Process',
            subject: 'Inventory',
            message: 'the inventory result carries no scene revision digest',
          },
        ],
        extra: { processResults, commands },
      });
    }
    if (request.sceneRevisionDigest !== null && request.sceneRevisionDigest !== inventory.sceneRevisionDigest) {
      return emptyDocument({
        request,
        statusType: 'Failed',
        code: FAILURE_CODES.sceneRevisionMismatch,
        failures: [
          {
            code: FAILURE_CODES.sceneRevisionMismatch,
            severityType: 'Error',
            subjectType: 'SceneRevision',
            subject: request.sceneRevisionDigest,
            message: `the request declares ${request.sceneRevisionDigest} but the measured scene is ${inventory.sceneRevisionDigest}`,
          },
        ],
        extra: {
          measuredSceneRevisionDigest: inventory.sceneRevisionDigest,
          blenderVersion: inventory.blenderVersion ?? null,
          sourceBaseline: { blendPath, sha256Before, sha256After: sha256Before, bytesUnchanged: existsSync(blendPath) },
          processResults,
          commands,
        },
      });
    }
    const sceneRevisionDigest = inventory.sceneRevisionDigest;

    // Sample targets from the geometry the project actually contains. The sampler
    // lives in the kernel, so the pure path and the Blender path probe the same
    // points for the same triangles.
    const rawTargets = [];
    const measureTargets = [];
    for (const target of request.targets) {
      const inventoryTarget = inventory.targets.find((entry) => entry.targetId === target.targetId);
      let samples;
      let triangleCount = 0;
      let bounds = target.boundingBox;
      if (inventoryTarget && inventoryTarget.found) {
        triangleCount = inventoryTarget.triangleCount;
        bounds = inventoryTarget.bounds;
        if (target.surfaceSamples !== null) {
          samples = target.surfaceSamples.map((sample) => ({
            sampleIndex: sample.sampleIndex,
            point: [...sample.point],
            normal: sample.normal === null ? [0, 0, 1] : [...sample.normal],
            triangleIndex: null,
            objectName: target.objectName,
          }));
        } else {
          samples = sampleSurfacePoints(targetTrianglesFromInventory(inventoryTarget), target.sampleCount);
        }
      } else {
        samples = [];
      }
      rawTargets.push({
        targetId: target.targetId,
        objectName: target.objectName,
        triangleCount,
        sampleCount: samples.length,
        samples,
        bounds,
      });
      measureTargets.push({
        targetId: target.targetId,
        objectName: target.objectName,
        samples: samples.map((sample) => sample.point),
      });
    }

    const measuredObservations = request.observations.filter(
      (observation) => observation.frameSceneRevisionDigest === sceneRevisionDigest,
    );
    writeFileSync(
      measureRequestPath,
      JSON.stringify(
        {
          stageType: 'Measure',
          blendPath,
          sceneRevisionDigest,
          includeHiddenObjects: options.includeHiddenObjects === true,
          hitDistanceTolerance: options.hitDistanceTolerance ?? 1e-3,
          targets: measureTargets,
          observations: measuredObservations.map((observation) => ({
            observationId: observation.observationId,
            cameraName: observation.cameraName,
            cameraPose: observation.cameraPose,
            resolution: observation.resolution,
          })),
        },
        null,
        2,
      ),
      'utf8',
    );
    const measureCommand = buildCoverageCommand({
      roleType: 'Measure',
      blenderPath,
      scriptPath,
      requestPath: measureRequestPath,
      resultPath: measureResultPath,
    });
    commands.push({ ...measureCommand, argv: [...measureCommand.argv] });
    const measureProcess = await runner({
      roleType: 'Measure',
      executablePath: measureCommand.executablePath,
      argv: [...measureCommand.argv],
      shell: false,
      timeoutMs: options.timeoutMs ?? 600000,
      environment,
    });
    processResults.push(receipt('Measure', measureCommand, measureProcess));
    if (measureProcess.exitCode !== 0 || measureProcess.timedOut) {
      return emptyDocument({
        request,
        statusType: 'Failed',
        code: FAILURE_CODES.processFailed,
        failures: [
          {
            code: FAILURE_CODES.processFailed,
            severityType: 'Error',
            subjectType: 'Process',
            subject: 'Measure',
            message: `the Blender measure process exited ${String(measureProcess.exitCode)}: ${stderrTail(measureProcess)}`,
          },
        ],
        extra: {
          measuredSceneRevisionDigest: sceneRevisionDigest,
          blenderVersion: inventory.blenderVersion ?? null,
          processResults,
          commands,
          sourceBaseline: { blendPath, sha256Before, sha256After: sha256Before, bytesUnchanged: existsSync(blendPath) },
        },
      });
    }
    if (!existsSync(measureResultPath)) {
      return emptyDocument({
        request,
        statusType: 'Failed',
        code: FAILURE_CODES.processFailed,
        failures: [
          {
            code: FAILURE_CODES.processFailed,
            severityType: 'Error',
            subjectType: 'Process',
            subject: 'Measure',
            message: 'the Blender measure process wrote no result file',
          },
        ],
        extra: { processResults, commands },
      });
    }
    const measure = readResultFile(measureResultPath);
    if (measure.sceneRevisionDigest !== sceneRevisionDigest) {
      return emptyDocument({
        request,
        statusType: 'Failed',
        code: FAILURE_CODES.sceneRevisionMismatch,
        failures: [
          {
            code: FAILURE_CODES.sceneRevisionMismatch,
            severityType: 'Error',
            subjectType: 'SceneRevision',
            subject: measure.sceneRevisionDigest,
            message: 'the measure process reported a different scene revision than the inventory process',
          },
        ],
        extra: { processResults, commands, measuredSceneRevisionDigest: sceneRevisionDigest },
      });
    }

    const rawObservations = [];
    for (const observationResult of measure.observations) {
      const observation = measuredObservations.find((entry) => entry.observationId === observationResult.observationId);
      if (!observation) continue;
      const frameEvidence = verifyFrameEvidence(observation);
      if (observationResult.cameraMissing === true) {
        rawObservations.push({
          observationId: observation.observationId,
          exclusionCode: FAILURE_CODES.cameraMissing,
          message: `camera ${String(observation.cameraName)} does not exist in the measured scene`,
        });
        continue;
      }
      if (frameEvidence.statusType === 'Mismatch') {
        rawObservations.push({
          observationId: observation.observationId,
          exclusionCode: frameEvidence.code,
          message: frameEvidence.message,
          frameEvidenceStatusType: 'Mismatch',
        });
        continue;
      }
      const cameraPose = observationResult.cameraPose;
      if (cameraPose === null || typeof cameraPose !== 'object') {
        rawObservations.push({
          observationId: observation.observationId,
          exclusionCode: FAILURE_CODES.measurementInvalid,
          message: 'the measure process returned no camera pose for the observation',
        });
        continue;
      }
      const camera = createCameraBasis(cameraPose, observation.resolution);
      const outcomesByTarget = {};
      const screenFractionByTarget = {};
      for (const target of rawTargets) {
        outcomesByTarget[target.targetId] = outcomeArraysFromScript(observationResult.outcomes ?? [], target.targetId);
        const projection = projectPointsToImage(
          camera,
          target.samples.map((sample) => sample.point),
          observation.resolution,
        );
        screenFractionByTarget[target.targetId] = projection.screenFraction;
      }
      rawObservations.push({
        observationId: observation.observationId,
        cameraPose,
        cameraPoseDigest: computeCameraPoseDigest(cameraPose),
        poseSourceType: observationResult.poseSourceType ?? 'Measured',
        cameraBasis: camera,
        outcomesByTarget,
        screenFractionByTarget,
        frameEvidenceStatusType: frameEvidence.statusType,
        message: null,
      });
    }

    const raw = {
      sceneRevisionDigest,
      targets: rawTargets,
      observations: rawObservations,
      raysCast: measure.rayCount ?? 0,
      triangleCount: inventory.triangleCount ?? 0,
    };
    const observationStatuses = [];
    for (const observation of request.observations) {
      if (observation.frameSceneRevisionDigest !== sceneRevisionDigest) {
        observationStatuses.push({
          observationId: observation.observationId,
          statusType: 'StaleSceneRevision',
          frameSceneRevisionDigest: observation.frameSceneRevisionDigest,
          arrivalEventSucceeded: observation.arrivalEventSucceeded,
          cameraName: observation.cameraName,
          cameraPose: observation.cameraPose,
          cameraPoseDigest: null,
          frameEvidenceStatusType: 'NotVerified',
          viewDirectionTypes: [],
        });
        continue;
      }
      const measured = rawObservations.find((entry) => entry.observationId === observation.observationId);
      if (!measured) {
        observationStatuses.push({
          observationId: observation.observationId,
          statusType: 'Unmeasured',
          exclusionCode: FAILURE_CODES.measurementInvalid,
          frameSceneRevisionDigest: observation.frameSceneRevisionDigest,
          arrivalEventSucceeded: observation.arrivalEventSucceeded,
          cameraName: observation.cameraName,
          cameraPose: observation.cameraPose,
          message: 'the measurement process returned no result for this observation',
        });
        continue;
      }
      observationStatuses.push({
        observationId: observation.observationId,
        statusType: measured.exclusionCode ? 'FrameInvalid' : 'Valid',
        exclusionCode: measured.exclusionCode ?? null,
        message: measured.message ?? null,
        frameSceneRevisionDigest: observation.frameSceneRevisionDigest,
        arrivalEventSucceeded: observation.arrivalEventSucceeded,
        cameraName: observation.cameraName,
        cameraPose: measured.cameraPose,
        cameraPoseDigest: measured.cameraPoseDigest,
        poseSourceType: measured.poseSourceType,
        frameEvidenceStatusType: measured.frameEvidenceStatusType ?? 'NotVerified',
        outcomesByTarget: measured.outcomesByTarget,
        screenFractionByTarget: measured.screenFractionByTarget,
        cameraBasis: measured.cameraBasis,
        viewDirectionTypes: [],
      });
    }
    const evaluation = evaluateCoverage(
      request,
      { ...raw, observations: observationStatuses },
      { modeType: 'BlenderProcess' },
    );
    const sha256After = await sha256File(blendPath);
    const sourceBaseline = {
      blendPath,
      bytes: statSync(blendPath).size,
      sha256Before,
      sha256After,
      bytesUnchanged: sha256Before === sha256After,
      measuredSceneRevisionDigest: sceneRevisionDigest,
    };
    return buildMeasurementDocument({
      request,
      raw,
      evaluation,
      context: {
        measurementModeType: 'BlenderProcess',
        measurementStatusType: 'Measured',
        code: 'CoverageMeasured',
        processResults,
        commands: commands.map((command) => ({ roleType: command.roleType, executablePath: command.executablePath, argv: [...command.argv], shell: false })),
        blenderVersion: inventory.blenderVersion ?? null,
        sourceBaseline,
        durationMs: Date.now() - startedAt,
      },
    });
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}
