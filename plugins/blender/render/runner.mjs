// Execute one controlled comparison experiment against a real Blender.
//
// The runner is the only module here that touches bytes and processes. Its order
// is deliberate, and every step exists because skipping it would let a frame look
// comparable when it is not:
//
//   1. validate the declaration, lock the source revision by SHA-256;
//   2. find Blender before creating anything (a missing tool leaves no directory
//      behind and no fabricated frame);
//   3. copy the source into the output directory and open only the copy, so an
//      accidental save can never reach the original document;
//   4. run one `Inventory` process: it proves every declared camera exists, reads
//      its world matrix and optics, pins the fixed conditions and reports what
//      actually took effect;
//   5. decide which conditions may be reused from recorded frames (only when the
//      caller asked for `onlyMissing`), and render the rest in one `Render`
//      process that re-opens the baseline for every condition;
//   6. re-hash the original source, re-read every frame from disk and let the
//      validator decide `Valid` / `Invalid`.
//
// The process port is C11's: `requiredArgumentPrefix()` supplies the frozen
// isolation flags and the runner receives an argument *array*, never a command
// line. C11's role vocabulary is C11's own, so this layer labels its request
// `Render` without asking the session plugin to widen its type.

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';

import {
  EXPERIMENT_STATUS_TYPES,
  ExperimentValidationError,
  FAILURE_CODES,
  REUSE_REJECTION_CODES,
  computeExperimentDigest,
  computeFixedConditionsDigest,
  expandConditionTable,
  frameFileNameFor,
  matchExistingFrames,
  validateRenderExperimentSpec,
} from './experiment_schema.mjs';
import { auditExperimentResult, diffFixedConditions, failure, inspectFrameEvidence } from './validator.mjs';
import {
  createNodeProcessRunner,
  detectBlenderBinary,
  findMarker,
  normalizeProcessResult,
  requiredArgumentPrefix,
  sha256File,
} from '../session/process_port.mjs';

export const EXPERIMENT_REQUEST_VERSION = '1.0.0';
export const EXPERIMENT_REPORT_MARKER = 'MAHO_EXPERIMENT_REPORT';
export const EXPERIMENT_FAILURE_MARKER = 'MAHO_EXPERIMENT_FAILURE';

const EXPERIMENT_SCRIPT = join(import.meta.dirname, 'scripts', 'run_experiment.py');
const DEFAULT_TIMEOUT_MS = 1800000;
const STAGE_INVENTORY = 'Inventory';
const STAGE_RENDER = 'Render';

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ensureDirectory(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

function writeJsonDocument(path, document) {
  ensureDirectory(dirname(path));
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8' });
}

function readJsonDocument(path) {
  try {
    const text = readFileSync(path, 'utf8');
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return null;
  }
}

function fileBytesOf(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function stderrTail(stderr, limit = 1600) {
  const text = String(stderr ?? '').trim();
  return text.length <= limit ? text : text.slice(text.length - limit);
}

function normalizeReportFailure(entry) {
  return {
    code: typeof entry.code === 'string' && entry.code.length > 0 ? entry.code : FAILURE_CODES.renderFailed,
    severityType: entry.severityType === 'Warning' ? 'Warning' : 'Error',
    subjectType: typeof entry.subjectType === 'string' ? entry.subjectType : 'Experiment',
    subject: typeof entry.subject === 'string' ? entry.subject : 'experiment',
    message: typeof entry.message === 'string' ? entry.message : 'no message was recorded',
    detailType: typeof entry.detailType === 'string' ? entry.detailType : null,
    conditionKey: typeof entry.conditionKey === 'string' ? entry.conditionKey : null,
  };
}

function failureKeyOf(entry) {
  return [entry.code, entry.detailType ?? '', entry.conditionKey ?? '', entry.subject, entry.message].join('|');
}

function pushUniqueFailure(failures, entry) {
  const key = failureKeyOf(entry);
  if (failures.some((existing) => failureKeyOf(existing) === key)) return;
  failures.push(entry);
}

function mergeReportFailures(failures, warnings, report) {
  for (const entry of Array.isArray(report?.failures) ? report.failures : []) {
    if (!isPlainObject(entry)) continue;
    const normalized = normalizeReportFailure(entry);
    if (normalized.severityType === 'Warning') {
      const key = failureKeyOf(normalized);
      if (!warnings.some((existing) => failureKeyOf(existing) === key)) warnings.push(normalized);
      continue;
    }
    pushUniqueFailure(failures, normalized);
  }
}

/**
 * Assemble the argument vector of one experiment process.
 *
 * The three isolation flags come from the session process port's frozen prefix;
 * this layer only appends its own script and the two document paths.
 */
export function buildExperimentCommand(options = {}) {
  const executablePath = options.executablePath;
  if (typeof executablePath !== 'string' || !isAbsolute(executablePath)) {
    throw new TypeError('the Blender executable must be an absolute path');
  }
  const scriptPath = options.scriptPath ?? EXPERIMENT_SCRIPT;
  if (typeof scriptPath !== 'string' || !isAbsolute(scriptPath)) {
    throw new TypeError('the experiment script must be an absolute path');
  }
  for (const key of ['requestPath', 'reportPath']) {
    if (typeof options[key] !== 'string' || !isAbsolute(options[key])) {
      throw new TypeError(`the experiment ${key} must be an absolute path`);
    }
  }
  const argv = [...requiredArgumentPrefix(), '--python', scriptPath, '--', options.requestPath, options.reportPath];
  return Object.freeze({
    roleType: 'Render',
    executablePath,
    argv: Object.freeze(argv),
    shell: false,
    workingDirectory: options.workingDirectory ?? null,
  });
}

async function invokeExperiment(runner, command, options) {
  const request = {
    roleType: command.roleType,
    executablePath: command.executablePath,
    argv: [...command.argv],
    shell: false,
    cwd: options.workingDirectory ?? null,
    environment: options.environment,
    timeoutMs: options.timeoutMs,
    signal: options.signal ?? null,
  };
  let result;
  try {
    result = await runner(request);
  } catch (error) {
    result = { exitCode: null, stdout: '', stderr: error instanceof Error ? error.message : String(error), spawnErrorCode: 'RunnerThrew' };
  }
  const normalized = normalizeProcessResult(result, { roleType: command.roleType });
  return { command, request, result: normalized };
}

function defaultSourceBaseline() {
  return {
    sourceBlendPath: null,
    expectedSha256: null,
    observedSha256Before: null,
    observedSha256After: null,
    bytes: 0,
    isolatedCopyPath: null,
    isolatedCopySha256: null,
    bytesUnchanged: false,
  };
}

/**
 * Run one controlled experiment.
 *
 * Returns a result document whose `comparisonValidityType` answers the only
 * question a controlled comparison may answer: can these frames be compared at
 * all? `statusType` reports whether the run completed, failed, or could not start
 * because Blender is missing. Both fields are always present.
 */
export async function executeRenderExperiment(options = {}) {
  const startedAt = Date.now();
  const startedAtUtc = new Date().toISOString();
  const outputDirectory = options.outputDirectory;
  if (typeof outputDirectory !== 'string' || !isAbsolute(outputDirectory)) {
    throw new TypeError('executeRenderExperiment needs an absolute outputDirectory');
  }
  const runner = options.runner ?? createNodeProcessRunner();
  const environment = options.environment;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const baseDirectory =
    typeof options.baseDirectory === 'string' && isAbsolute(options.baseDirectory) ? options.baseDirectory : process.cwd();
  const onlyMissing = options.onlyMissing === true;
  if (options.requireSelfContained !== undefined && typeof options.requireSelfContained !== 'boolean') {
    throw new TypeError('executeRenderExperiment requires a boolean requireSelfContained option');
  }
  const requireSelfContained = options.requireSelfContained === true;
  const commands = [];
  const processResults = [];
  const failures = [];
  const warnings = [];
  const sourceBaseline = defaultSourceBaseline();
  let outputReady = false;
  let spec = null;

  const commonResult = (extra) => {
    const document = {
      experimentSchemaVersion: spec?.experimentSchemaVersion ?? '1.0.0',
      experimentId: null,
      experimentDigest: null,
      conditionCount: 0,
      renderedCount: 0,
      reusedCount: 0,
      comparisonValidityType: 'Invalid',
      sourceBaseline,
      fixedConditions: spec?.fixedConditions ?? null,
      fixedConditionsDigest: null,
      fixedConditionsObserved: null,
      sceneSettingsDigest: null,
      cameras: [],
      conditions: [],
      frames: [],
      failures,
      warnings,
      checks: [],
      existingFrameRejections: [],
      blenderDetection: null,
      blenderVersion: null,
      blenderVersionTuple: null,
      blenderBuildHash: null,
      commands,
      processResults,
      outputDirectory,
      requestPath: null,
      reportPath: null,
      resultPath: null,
      startedAtUtc,
      completedAtUtc: null,
      durationMs: 0,
      ...extra,
    };
    document.completedAtUtc = extra.completedAtUtc ?? new Date().toISOString();
    document.durationMs = extra.durationMs ?? Date.now() - startedAt;
    sourceBaseline.bytesUnchanged =
      sourceBaseline.observedSha256Before !== null && sourceBaseline.observedSha256Before === sourceBaseline.observedSha256After;
    if (outputReady) {
      document.resultPath = join(outputDirectory, 'experiment-result.json');
      writeJsonDocument(document.resultPath, document);
    }
    return document;
  };

  // 1. The declaration itself.
  try {
    spec = validateRenderExperimentSpec(options.spec);
  } catch (error) {
    pushUniqueFailure(
      failures,
      failure(
        FAILURE_CODES.experimentSpecInvalid,
        'Experiment',
        'spec',
        error instanceof Error ? error.message : String(error),
        { detailType: error instanceof ExperimentValidationError ? error.code : null },
      ),
    );
    return commonResult({ statusType: 'Failed', code: 'ComparisonInvalid', comparisonValidityType: 'Invalid' });
  }

  // 2. The source revision, locked before anything opens it.
  const sourcePath = isAbsolute(spec.sourceBlendPath) ? resolvePath(spec.sourceBlendPath) : resolvePath(baseDirectory, spec.sourceBlendPath);
  sourceBaseline.sourceBlendPath = sourcePath;
  sourceBaseline.expectedSha256 = spec.expectedSourceSha256;
  if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
    pushUniqueFailure(failures, failure(FAILURE_CODES.sourceMissing, 'Source', sourcePath, 'the declared source project is not a readable file'));
    return commonResult({ statusType: 'Failed', code: 'ComparisonInvalid', comparisonValidityType: 'Invalid' });
  }
  sourceBaseline.bytes = fileBytesOf(sourcePath);
  const observedBefore = await sha256File(sourcePath);
  sourceBaseline.observedSha256Before = observedBefore;
  sourceBaseline.observedSha256After = observedBefore;
  if (observedBefore !== spec.expectedSourceSha256) {
    pushUniqueFailure(
      failures,
      failure(
        FAILURE_CODES.sourceDigestMismatch,
        'Source',
        sourcePath,
        `the source hashes to ${observedBefore} instead of the declared ${spec.expectedSourceSha256}`,
      ),
    );
    return commonResult({ statusType: 'Failed', code: 'ComparisonInvalid', comparisonValidityType: 'Invalid' });
  }

  // 3. The tool. A missing Blender must leave no directory and no frame behind.
  const detection = options.blenderPath
    ? {
        statusType: 'Found',
        code: 'ToolFound',
        logicalId: 'blender',
        binaryPath: options.blenderPath,
        binaryName: null,
        sourceType: 'ExplicitPath',
        searchedSourceTypes: ['ExplicitPath'],
        diagnostics: [],
      }
    : detectBlenderBinary({ environment });
  if (detection.statusType !== 'Found') {
    const message = detection.diagnostics[0]?.message ?? 'no Blender executable is available';
    pushUniqueFailure(failures, failure(FAILURE_CODES.toolMissing, 'Tool', 'blender', message));
    return commonResult({
      statusType: 'Unavailable',
      code: 'ToolMissing',
      comparisonValidityType: 'Invalid',
      blenderDetection: detection,
    });
  }

  // 4. The table and the identities of the experiment.
  const table = expandConditionTable(spec);
  const fixedConditionsDigest = computeFixedConditionsDigest(spec.fixedConditions);
  const experimentDigest = computeExperimentDigest(spec);
  const experimentId = `experiment-${experimentDigest.slice('sha256:'.length, 'sha256:'.length + 16)}`;

  // 5. Isolation: the source is copied, and only the copy is opened.
  ensureDirectory(outputDirectory);
  outputReady = true;
  const isolatedDirectory = join(outputDirectory, 'isolated');
  ensureDirectory(isolatedDirectory);
  const isolatedCopyPath = join(isolatedDirectory, 'baseline-copy.blend');
  rmSync(isolatedCopyPath, { force: true });
  copyFileSync(sourcePath, isolatedCopyPath);
  const isolatedCopySha256 = await sha256File(isolatedCopyPath);
  sourceBaseline.isolatedCopyPath = isolatedCopyPath;
  sourceBaseline.isolatedCopySha256 = isolatedCopySha256;
  if (isolatedCopySha256 !== spec.expectedSourceSha256) {
    pushUniqueFailure(
      failures,
      failure(FAILURE_CODES.isolatedCopyMismatch, 'Source', isolatedCopyPath, 'the isolated copy does not hash to the declared source revision'),
    );
    sourceBaseline.observedSha256After = await sha256File(sourcePath);
    return commonResult({
      statusType: 'Failed',
      code: 'ComparisonInvalid',
      comparisonValidityType: 'Invalid',
      experimentId,
      experimentDigest,
      conditionCount: table.conditionCount,
      fixedConditionsDigest,
      blenderDetection: detection,
    });
  }

  // 6. Inventory: cameras, optics and the fixed-condition lock.
  const inventoryRequestPath = join(outputDirectory, 'experiment-request-inventory.json');
  const inventoryReportPath = join(outputDirectory, 'experiment-report-inventory.json');
  const inventoryRequest = {
    requestVersion: EXPERIMENT_REQUEST_VERSION,
    experimentId,
    modeType: STAGE_INVENTORY,
    requireSelfContained,
    sourceBlendPath: isolatedCopyPath,
    outputDirectory,
    fixedConditions: spec.fixedConditions,
    cameras: spec.cameras.map((camera) => ({ name: camera.name })),
  };
  writeJsonDocument(inventoryRequestPath, inventoryRequest);
  rmSync(inventoryReportPath, { force: true });
  const inventoryCommand = buildExperimentCommand({
    executablePath: detection.binaryPath,
    requestPath: inventoryRequestPath,
    reportPath: inventoryReportPath,
    workingDirectory: outputDirectory,
  });
  commands.push({ roleType: inventoryCommand.roleType, stageType: STAGE_INVENTORY, executablePath: inventoryCommand.executablePath, argv: [...inventoryCommand.argv], shell: inventoryCommand.shell });
  const inventoryRun = await invokeExperiment(runner, inventoryCommand, { workingDirectory: outputDirectory, environment, timeoutMs, signal: options.signal });
  processResults.push({ stageType: STAGE_INVENTORY, ...inventoryRun.result });
  const inventoryReport = readJsonDocument(inventoryReportPath);
  if (inventoryReport === null) {
    const marker = findMarker(inventoryRun.result.stdout, EXPERIMENT_FAILURE_MARKER);
    pushUniqueFailure(
      failures,
      failure(
        FAILURE_CODES.renderFailed,
        'Process',
        STAGE_INVENTORY,
        `the inventory process exited ${String(inventoryRun.result.exitCode)} without a report${
          marker === null ? '' : ` (${String(marker.errorType ?? 'unknown')})`
        }: ${stderrTail(inventoryRun.result.stderr)}`,
      ),
    );
    sourceBaseline.observedSha256After = await hashSourceQuietly(sourcePath);
    return commonResult({
      statusType: 'Failed',
      code: 'ComparisonInvalid',
      comparisonValidityType: 'Invalid',
      experimentId,
      experimentDigest,
      conditionCount: table.conditionCount,
      fixedConditionsDigest,
      blenderDetection: detection,
      requestPath: inventoryRequestPath,
      reportPath: inventoryReportPath,
    });
  }
  mergeReportFailures(failures, warnings, inventoryReport);
  const inventoryFailed =
    inventoryReport.statusType !== 'Inspected' ||
    failures.some((entry) => entry.severityType === 'Error');
  if (inventoryFailed) {
    sourceBaseline.observedSha256After = await hashSourceQuietly(sourcePath);
    return commonResult({
      statusType: 'Failed',
      code: 'ComparisonInvalid',
      comparisonValidityType: 'Invalid',
      experimentId,
      experimentDigest,
      conditionCount: table.conditionCount,
      fixedConditionsDigest,
      fixedConditionsObserved: inventoryReport.fixedConditionsObserved ?? null,
      sceneSettingsDigest: inventoryReport.sceneSettingsDigest ?? null,
      cameras: Array.isArray(inventoryReport.cameras) ? inventoryReport.cameras : [],
      blenderDetection: detection,
      requestPath: inventoryRequestPath,
      reportPath: inventoryReportPath,
    });
  }

  // 7. Reuse only what a previous run really recorded, and only when asked.
  const inventoryCameras = Array.isArray(inventoryReport.cameras) ? inventoryReport.cameras : [];
  const cameraByName = new Map();
  for (const entry of inventoryCameras) {
    if (isPlainObject(entry) && typeof entry.name === 'string') cameraByName.set(entry.name, entry);
  }
  const existingFrameRejections = [];
  const reused = [];
  let pending = table.conditions;
  if (onlyMissing) {
    const matched = matchExistingFrames({
      conditions: table.conditions,
      existingFrames: spec.existingFrames,
      sourceSha256: spec.expectedSourceSha256,
      fixedConditionsDigest,
    });
    existingFrameRejections.push(...matched.rejections);
    const stillMissing = [];
    for (const entry of matched.reused) {
      const cameraEntry = cameraByName.get(entry.condition.cameraName);
      if (!isPlainObject(cameraEntry) || cameraEntry.cameraDigest !== entry.record.cameraDigest) {
        existingFrameRejections.push({
          conditionKey: entry.condition.conditionKey,
          code: REUSE_REJECTION_CODES.cameraDigestMismatch,
          message: 'the recorded camera summary is not the summary of this source revision',
        });
        stillMissing.push(entry.condition);
        continue;
      }
      const evidence = inspectFrameEvidence(entry.record, spec.fixedConditions.resolution);
      if (evidence.failures.length > 0) {
        const first = evidence.failures[0];
        existingFrameRejections.push({
          conditionKey: entry.condition.conditionKey,
          code: first.code === FAILURE_CODES.missingFrame ? REUSE_REJECTION_CODES.fileMissing : REUSE_REJECTION_CODES.fileInvalid,
          message: first.message,
        });
        stillMissing.push(entry.condition);
        continue;
      }
      reused.push(entry);
    }
    pending = [...matched.missing, ...stillMissing].sort((left, right) =>
      left.conditionKey < right.conditionKey ? -1 : left.conditionKey > right.conditionKey ? 1 : 0,
    );
  }

  // 8. Render every condition that was not reused.
  let renderReport = null;
  let renderRequestPath = null;
  let renderReportPath = null;
  if (pending.length > 0) {
    renderRequestPath = join(outputDirectory, 'experiment-request-render.json');
    renderReportPath = join(outputDirectory, 'experiment-report-render.json');
    const renderRequest = {
      requestVersion: EXPERIMENT_REQUEST_VERSION,
      experimentId,
      modeType: STAGE_RENDER,
      requireSelfContained,
      sourceBlendPath: isolatedCopyPath,
      outputDirectory,
      fixedConditions: spec.fixedConditions,
      lockedFixedConditionsObserved: inventoryReport.fixedConditionsObserved,
      cameras: spec.cameras.map((camera) => {
        const inventoryEntry = cameraByName.get(camera.name);
        return { name: camera.name, cameraDigest: inventoryEntry?.cameraDigest ?? null };
      }),
      conditions: pending.map((condition) => ({
        conditionKey: condition.conditionKey,
        cameraName: condition.cameraName,
        framePath: join(outputDirectory, frameFileNameFor(condition)),
        assignments: condition.assignments.map((assignment) => ({
          variableId: assignment.variableId,
          variableType: assignment.variableType,
          target: assignment.target,
          level: assignment.level,
        })),
      })),
    };
    writeJsonDocument(renderRequestPath, renderRequest);
    rmSync(renderReportPath, { force: true });
    const renderCommand = buildExperimentCommand({
      executablePath: detection.binaryPath,
      requestPath: renderRequestPath,
      reportPath: renderReportPath,
      workingDirectory: outputDirectory,
    });
    commands.push({ roleType: renderCommand.roleType, stageType: STAGE_RENDER, executablePath: renderCommand.executablePath, argv: [...renderCommand.argv], shell: renderCommand.shell });
    const renderRun = await invokeExperiment(runner, renderCommand, { workingDirectory: outputDirectory, environment, timeoutMs, signal: options.signal });
    processResults.push({ stageType: STAGE_RENDER, ...renderRun.result });
    renderReport = readJsonDocument(renderReportPath);
    if (renderReport === null) {
      const marker = findMarker(renderRun.result.stdout, EXPERIMENT_FAILURE_MARKER);
      pushUniqueFailure(
        failures,
        failure(
          renderRun.result.timedOut ? FAILURE_CODES.experimentTimeout : FAILURE_CODES.renderFailed,
          'Process',
          STAGE_RENDER,
          `the render process exited ${String(renderRun.result.exitCode)} without a report${
            marker === null ? '' : ` (${String(marker.errorType ?? 'unknown')})`
          }: ${stderrTail(renderRun.result.stderr)}`,
        ),
      );
    } else {
      mergeReportFailures(failures, warnings, renderReport);
    }
  }

  // 9. Assemble the evidence: one condition record and, where it exists, one frame.
  const renderConditionByKey = new Map();
  for (const entry of Array.isArray(renderReport?.conditions) ? renderReport.conditions : []) {
    if (isPlainObject(entry) && typeof entry.conditionKey === 'string') renderConditionByKey.set(entry.conditionKey, entry);
  }
  const reusedByKey = new Map(reused.map((entry) => [entry.condition.conditionKey, entry]));
  const conditions = [];
  const frames = [];
  let renderedCount = 0;
  let reusedCount = 0;
  const inventoryObserved = inventoryReport.fixedConditionsObserved ?? null;
  const inventorySettingsDigest = inventoryReport.sceneSettingsDigest ?? null;

  for (const condition of table.conditions) {
    const conditionKey = condition.conditionKey;
    const reusedEntry = reusedByKey.get(conditionKey);
    if (reusedEntry !== undefined) {
      const record = reusedEntry.record;
      const targetFramePath = join(outputDirectory, frameFileNameFor(condition));
      ensureDirectory(dirname(targetFramePath));
      const samePath = resolvePath(record.framePath).toLowerCase() === resolvePath(targetFramePath).toLowerCase();
      if (!samePath) {
        rmSync(targetFramePath, { force: true });
        copyFileSync(record.framePath, targetFramePath);
      }
      const evidence = inspectFrameEvidence({ ...record, framePath: targetFramePath }, spec.fixedConditions.resolution);
      if (evidence.failures.length > 0) {
        for (const entry of evidence.failures) pushUniqueFailure(failures, entry);
        conditions.push({
          conditionKey,
          cameraName: condition.cameraName,
          executionModeType: 'ReusedExisting',
          statusType: 'Failed',
          appliedVariables: [],
          frameFileName: frameFileNameFor(condition),
          framePath: targetFramePath,
          frameBytes: null,
          frameSha256: null,
          resolution: null,
          durationMs: 0,
          renderDurationMs: 0,
          reusedFromPath: record.framePath,
          openedSourceSha256: null,
          failureCode: evidence.failures[0].code,
        });
        continue;
      }
      const frameRecord = {
        conditionKey,
        cameraName: condition.cameraName,
        conditionDigest: condition.conditionDigest,
        cameraDigest: record.cameraDigest,
        fixedConditionsDigest,
        sourceSha256: spec.expectedSourceSha256,
        frameFileName: frameFileNameFor(condition),
        framePath: targetFramePath,
        frameBytes: record.frameBytes,
        frameSha256: record.frameSha256,
        resolution: { width: evidence.summary.width, height: evidence.summary.height },
        executionModeType: 'ReusedExisting',
        reusedFromPath: samePath ? null : record.framePath,
        appliedVariables: Array.isArray(record.appliedVariables) ? record.appliedVariables : [],
        openedSourceSha256: spec.expectedSourceSha256,
        durationMs: 0,
        renderDurationMs: 0,
      };
      frames.push(frameRecord);
      conditions.push({
        ...frameRecord,
        statusType: 'ReusedExisting',
        failureCode: null,
      });
      reusedCount += 1;
      continue;
    }

    const reportCondition = renderConditionByKey.get(conditionKey);
    if (reportCondition === undefined) {
      if (renderReport !== null) {
        pushUniqueFailure(
          failures,
          failure(FAILURE_CODES.renderFailed, 'Condition', conditionKey, 'the render process produced no record for this condition', {
            conditionKey,
          }),
        );
      }
      conditions.push({
        conditionKey,
        cameraName: condition.cameraName,
        executionModeType: 'Rendered',
        statusType: 'Failed',
        appliedVariables: [],
        frameFileName: frameFileNameFor(condition),
        framePath: join(outputDirectory, frameFileNameFor(condition)),
        frameBytes: null,
        frameSha256: null,
        resolution: null,
        durationMs: 0,
        renderDurationMs: 0,
        reusedFromPath: null,
        openedSourceSha256: null,
        failureCode: FAILURE_CODES.missingFrame,
      });
      continue;
    }

    const appliedVariables = Array.isArray(reportCondition.appliedVariables) ? reportCondition.appliedVariables : [];
    if (reportCondition.statusType !== 'Rendered') {
      const code = typeof reportCondition.failureCode === 'string' ? reportCondition.failureCode : FAILURE_CODES.conditionNotRendered;
      if (!failures.some((entry) => entry.conditionKey === conditionKey)) {
        pushUniqueFailure(
          failures,
          failure(code, 'Condition', conditionKey, typeof reportCondition.message === 'string' ? reportCondition.message : 'the condition did not render', {
            conditionKey,
          }),
        );
      }
      conditions.push({
        conditionKey,
        cameraName: condition.cameraName,
        executionModeType: 'Rendered',
        statusType: 'Failed',
        appliedVariables,
        frameFileName: frameFileNameFor(condition),
        framePath: reportCondition.framePath ?? join(outputDirectory, frameFileNameFor(condition)),
        frameBytes: null,
        frameSha256: null,
        resolution: null,
        durationMs: reportCondition.durationMs ?? 0,
        renderDurationMs: reportCondition.renderDurationMs ?? 0,
        reusedFromPath: null,
        openedSourceSha256: reportCondition.openedSourceSha256 ?? null,
        failureCode: code,
      });
      continue;
    }

    const frameRecord = {
      conditionKey,
      cameraName: condition.cameraName,
      conditionDigest: condition.conditionDigest,
      cameraDigest: reportCondition.cameraDigest ?? null,
      fixedConditionsDigest,
      sourceSha256: reportCondition.openedSourceSha256 ?? null,
      frameFileName: frameFileNameFor(condition),
      framePath: reportCondition.framePath ?? join(outputDirectory, frameFileNameFor(condition)),
      frameBytes: reportCondition.frameBytes ?? null,
      frameSha256: reportCondition.frameSha256 ?? null,
      resolution: reportCondition.resolution ?? null,
      executionModeType: 'Rendered',
      reusedFromPath: null,
      appliedVariables,
      openedSourceSha256: reportCondition.openedSourceSha256 ?? null,
      durationMs: reportCondition.durationMs ?? 0,
      renderDurationMs: reportCondition.renderDurationMs ?? 0,
    };

    // The runner re-derives the evidence the process claimed.
    const cameraEntry = cameraByName.get(condition.cameraName);
    if (!isPlainObject(cameraEntry) || cameraEntry.cameraDigest !== frameRecord.cameraDigest) {
      pushUniqueFailure(
        failures,
        failure(
          FAILURE_CODES.fixedConditionDrift,
          'Camera',
          condition.cameraName,
          'the camera summary of this frame is not the locked one; the observation point moved',
          { detailType: 'CameraTransformDrift', conditionKey },
        ),
      );
    }
    if (frameRecord.sourceSha256 !== spec.expectedSourceSha256) {
      pushUniqueFailure(
        failures,
        failure(
          FAILURE_CODES.sourceDigestMismatch,
          'Frame',
          conditionKey,
          `the condition opened source revision ${String(frameRecord.sourceSha256)}`,
          { conditionKey },
        ),
      );
    }
    if (inventoryObserved !== null && isPlainObject(reportCondition.fixedConditionsObserved)) {
      for (const drift of diffFixedConditions(inventoryObserved, reportCondition.fixedConditionsObserved)) {
        pushUniqueFailure(
          failures,
          failure(FAILURE_CODES.fixedConditionDrift, 'FixedCondition', drift.path, `the locked value ${JSON.stringify(drift.declared)} became ${JSON.stringify(drift.observed)}`, {
            detailType: 'FixedConditions',
            conditionKey,
          }),
        );
      }
    }
    if (inventorySettingsDigest !== null && reportCondition.sceneSettingsDigest !== inventorySettingsDigest) {
      pushUniqueFailure(
        failures,
        failure(
          FAILURE_CODES.fixedConditionDrift,
          'FixedCondition',
          'sceneSettingsDigest',
          'a scene setting outside the declared variables changed between conditions',
          { detailType: 'SceneSettingsIdentityDrift', conditionKey },
        ),
      );
    }
    const evidence = inspectFrameEvidence(frameRecord, spec.fixedConditions.resolution);
    if (evidence.failures.length > 0) {
      for (const entry of evidence.failures) pushUniqueFailure(failures, entry);
      conditions.push({
        ...frameRecord,
        statusType: 'Failed',
        failureCode: evidence.failures[0].code,
      });
      continue;
    }

    frames.push(frameRecord);
    conditions.push({
      ...frameRecord,
      statusType: 'Rendered',
      failureCode: null,
      fixedConditionsObserved: reportCondition.fixedConditionsObserved,
    });
    renderedCount += 1;
  }

  // 10. The original document must still be the document that was locked.
  sourceBaseline.observedSha256After = await hashSourceQuietly(sourcePath);
  if (sourceBaseline.observedSha256After !== spec.expectedSourceSha256) {
    pushUniqueFailure(
      failures,
      failure(
        FAILURE_CODES.sourceMutated,
        'Source',
        sourcePath,
        'the source bytes changed while the experiment ran; the frames are not all against one baseline',
      ),
    );
  }

  const draft = {
    experimentSchemaVersion: spec.experimentSchemaVersion,
    experimentId,
    experimentDigest,
    conditionCount: table.conditionCount,
    renderedCount,
    reusedCount,
    sourceBaseline,
    fixedConditions: spec.fixedConditions,
    fixedConditionsDigest,
    fixedConditionsObserved: inventoryObserved,
    sceneSettingsDigest: inventorySettingsDigest,
    cameras: inventoryCameras,
    conditions,
    frames,
    failures,
    existingFrameRejections,
  };
  const audit = auditExperimentResult(draft, { spec });
  for (const entry of audit.failures) pushUniqueFailure(failures, entry);
  const comparisonValidityType = failures.length === 0 ? 'Valid' : 'Invalid';
  const statusType = comparisonValidityType === 'Valid' ? EXPERIMENT_STATUS_TYPES[0] : EXPERIMENT_STATUS_TYPES[1];

  return commonResult({
    ...draft,
    statusType,
    code: statusType === 'Completed' ? 'Verified' : 'ComparisonInvalid',
    comparisonValidityType,
    checks: audit.checks,
    blenderDetection: detection,
    blenderVersion: inventoryReport.blenderVersion ?? null,
    blenderVersionTuple: inventoryReport.blenderVersionTuple ?? null,
    blenderBuildHash: inventoryReport.blenderBuildHash ?? null,
    requestPath: renderRequestPath ?? inventoryRequestPath,
    reportPath: renderReportPath ?? inventoryReportPath,
  });
}

async function hashSourceQuietly(path) {
  try {
    return await sha256File(path);
  } catch {
    return null;
  }
}
