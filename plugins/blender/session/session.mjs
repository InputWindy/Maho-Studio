// Native Blender project session: build in one process, read back in another.
//
// `executeBlenderBuild` is the whole mechanism:
//
//   1. validate the recipe against the schema, resolve its declared locations and
//      digest the normalised document;
//   2. refuse before any process starts when the recipe can never be satisfied
//      (missing baseline, target that would overwrite the baseline, no Blender);
//   3. run `build_scene.py` in a fresh `--background --factory-startup
//      --disable-autoexec` process, through the injected process port, and verify
//      the receipt: the process exit code alone is never accepted;
//   4. run `readback_scene.py` in a *second* fresh process with automatic script
//      execution disabled, opening the saved bytes;
//   5. prove the opened bytes are the built bytes (size and SHA-256), then compare
//      the readback against the declaration.
//
// The second process is what makes the claim falsifiable: the builder cannot
// report success on its own word. A process that exits 0 while a declared object,
// collection, instance or texture is missing is reported as `Failed` with the full
// loss report, and so is an unavailable render device or a corrupt project.
//
// `createBlenderSessionExecutor` adapts the same mechanism to the C01/C09
// Executor protocol, so a worker host can drive it over `sdk/transport` without
// this plugin importing any host module.

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, closeSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';

import { canonicalize, canonicalDigest } from '../../../sdk/index.mjs';
import { assertRelativePath } from '../../../sdk/transport/index.mjs';

import {
  DECLARATION_SCHEMA_VERSION,
  RecipeValidationError,
  deriveExpectedDeclaration,
  resolveRecipePaths,
  validateExpectedDeclaration,
  validateRecipe,
} from './recipe_schema.mjs';
import {
  LOSS_CODES,
  verifyReadbackAgainstDeclaration,
} from './comparator.mjs';
import {
  BLENDER_LOGICAL_ID,
  buildBlenderCommand,
  createNodeProcessRunner,
  detectBlenderBinary,
  findMarker,
  normalizeProcessResult,
  sha256File,
} from './process_port.mjs';

export const REQUEST_VERSION = '1.0.0';
export const OFFER_ID = 'studio.blender.native-scene-1.0';
export const PROTOCOL_NAME = 'studio.operator/1.0';

const SCRIPT_DIRECTORY = join(import.meta.dirname, 'scripts');
const BUILD_SCRIPT = join(SCRIPT_DIRECTORY, 'build_scene.py');
const READBACK_SCRIPT = join(SCRIPT_DIRECTORY, 'readback_scene.py');

const BLEND_MAGIC = Object.freeze({ Blend: 'BLENDER', Zstd: '\u0028\u00b5\u002f\u00fd', Gzip: '\u001f\u008b' });
const DEFAULT_BUILD_TIMEOUT_MS = 900000;
const DEFAULT_READBACK_TIMEOUT_MS = 600000;
const BUILD_FAILURE_MARKER = 'MAHO_BUILD_FAILURE';

const TYPE_REFERENCES = Object.freeze({
  project: Object.freeze({
    id: 'blender.native-project',
    version: '1.0.0',
    digest: canonicalDigest({ id: 'blender.native-project', version: '1.0.0', semantics: 'Blender native project bytes saved by a build process and opened again by an independent readback process' }),
  }),
  readback: Object.freeze({
    id: 'blender.readback',
    version: '1.0.0',
    digest: canonicalDigest({ id: 'blender.readback', version: '1.0.0', semantics: 'Independent enumeration of a Blender project: collections, objects, cameras, materials, images and loss report' }),
  }),
  verification: Object.freeze({
    id: 'blender.verification',
    version: '1.0.0',
    digest: canonicalDigest({ id: 'blender.verification', version: '1.0.0', semantics: 'Declarative comparison of a readback against an expected scene declaration' }),
  }),
});

const PROJECT_NAME = 'studio.blender.native-session';
const PROJECT_VERSION = '1.0.0';

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ensureDirectory(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

function writeTextFile(path, text) {
  ensureDirectory(dirname(path));
  writeFileSync(path, text, { encoding: 'utf8' });
}

function parseDocument(bytes) {
  const text = bytes.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) return JSON.parse(text.slice(1));
  return JSON.parse(text);
}

function fileBytesOf(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function blendFormatOf(path) {
  const header = Buffer.alloc(7);
  let read = 0;
  let descriptor = null;
  try {
    descriptor = openSync(path, 'r');
    read = readSync(descriptor, header, 0, header.length, 0);
  } catch {
    return { formatType: 'Unreadable', headerHex: null };
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // The descriptor is already gone.
      }
    }
  }
  const bytes = header.subarray(0, read);
  for (const [formatType, magic] of Object.entries(BLEND_MAGIC)) {
    if (bytes.toString('latin1').startsWith(magic)) return { formatType, headerHex: bytes.toString('hex') };
  }
  return { formatType: 'Unknown', headerHex: bytes.toString('hex') };
}

function diagnostic(code, message, severityType = 'Error') {
  return { code, severityType, message };
}

function emptyLossReport() {
  return {
    entries: [],
    missingDeclaredObjects: [],
    missingCollections: [],
    missingInstances: [],
    missingTextures: [],
    unavailableDevices: [],
    corruptBlendFiles: [],
    unassertedDeclarationMembers: [],
  };
}

function addLoss(lossReport, entry) {
  const key = `${entry.code}|${entry.subject}`;
  if (lossReport.entries.some((existing) => `${existing.code}|${existing.subject}` === key)) return;
  lossReport.entries.push(entry);
}

// ---------------------------------------------------------------------------------------------
// Recipe preparation
// ---------------------------------------------------------------------------------------------

function prepareRecipeDocument(options) {
  const recipe = validateRecipe(options.recipe);
  const recipeDigest = canonicalDigest(recipe);
  const resolved = resolveRecipePaths(recipe, {
    baseDirectory: options.recipeDirectory ?? process.cwd(),
    resolve: (target, baseDirectory) => (isAbsolute(target) ? target : resolvePath(baseDirectory, target)),
  });
  return { recipe, resolved, recipeDigest };
}

function prepareDeclaration(options, recipe, recipeDigest) {
  if (options.expected !== undefined && options.expected !== null) {
    const expected = validateExpectedDeclaration(options.expected);
    return { expected, derived: false };
  }
  return { expected: deriveExpectedDeclaration(recipe, { recipeDigest }), derived: true };
}

// ---------------------------------------------------------------------------------------------
// Process invocation through the port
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
    return {
      ok: false,
      request,
      result: normalizeProcessResult({ exitCode: null, stdout: '', stderr: error instanceof Error ? error.message : String(error), spawnErrorCode: 'RunnerThrew' }),
    };
  }
  try {
    return { ok: true, request, result: normalizeProcessResult(result, { roleType: command.roleType }) };
  } catch (error) {
    return {
      ok: false,
      request,
      result: normalizeProcessResult({
        exitCode: null,
        stdout: '',
        stderr: `the runner answered an unusable receipt: ${error instanceof Error ? error.message : String(error)}`,
        spawnErrorCode: 'RunnerReceiptInvalid',
      }),
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Readback
// ---------------------------------------------------------------------------------------------

const CORRUPT_PATTERNS = [
  /failed to read blend file/i,
  /file format is not supported/i,
  /missing dna block/i,
  /not a blend file/i,
  /cannot read file/i,
  /unable to open file/i,
];

function looksCorrupt(stderr) {
  return CORRUPT_PATTERNS.some((pattern) => pattern.test(String(stderr ?? '')));
}

function stderrTail(stderr, limit = 1600) {
  const text = String(stderr ?? '').trim();
  return text.length <= limit ? text : text.slice(text.length - limit);
}

/**
 * Read an arbitrary `.blend` project back in a brand new Blender process.
 *
 * The project is opened by Blender itself; a file that cannot be opened, that
 * carries no Blender header, that Blender reports as unreadable, or that opens as
 * something other than the requested path is `CorruptBlendFile`, never a success.
 */
export async function readbackBlenderProject(options = {}) {
  const startedAt = Date.now();
  const blendPath = options.blendPath;
  if (typeof blendPath !== 'string' || !isAbsolute(blendPath)) {
    throw new TypeError('readbackBlenderProject needs an absolute blendPath');
  }
  const readbackPath = options.readbackPath ?? `${blendPath}.readback.json`;
  if (!isAbsolute(readbackPath)) throw new TypeError('readbackBlenderProject needs an absolute readbackPath');
  const runner = options.runner ?? createNodeProcessRunner();
  const detection = detectBlenderBinary({ environment: options.environment, binaryPath: options.blenderPath });
  if (detection.statusType !== 'Found') {
    return {
      statusType: 'Unavailable',
      code: 'ToolMissing',
      readback: null,
      readbackPath,
      lossReport: emptyLossReport(),
      diagnostics: detection.diagnostics,
      processResult: null,
      command: null,
      durationMs: Date.now() - startedAt,
    };
  }
  if (!existsSync(blendPath)) {
    const lossReport = emptyLossReport();
    lossReport.corruptBlendFiles.push(blendPath);
    addLoss(lossReport, {
      code: LOSS_CODES.missingBlendFile,
      severityType: 'Error',
      subjectType: 'Project',
      subject: blendPath,
      message: 'the project to read back does not exist',
    });
    return {
      statusType: 'Failed',
      code: 'MissingBlendFile',
      readback: null,
      readbackPath,
      lossReport,
      diagnostics: [diagnostic(LOSS_CODES.missingBlendFile, 'the project to read back does not exist')],
      processResult: null,
      command: null,
      durationMs: Date.now() - startedAt,
    };
  }
  const header = blendFormatOf(blendPath);
  // A receipt from an earlier attempt in the same directory must never be
  // mistaken for this attempt's evidence.
  rmSync(readbackPath, { force: true });
  const command = buildBlenderCommand({
    roleType: 'Readback',
    blenderPath: detection.binaryPath,
    scriptPath: READBACK_SCRIPT,
    blendPath,
    arguments: [readbackPath],
  });
  const invocation = await invoke(runner, command, {
    workingDirectory: options.workingDirectory ?? null,
    environment: options.environment,
    timeoutMs: options.timeoutMs ?? DEFAULT_READBACK_TIMEOUT_MS,
    signal: options.signal ?? null,
  });
  const result = invocation.result;
  let document = null;
  let documentError = null;
  let readbackSha256 = null;
  if (existsSync(readbackPath)) {
    try {
      const bytes = readFileSync(readbackPath);
      document = parseDocument(bytes);
      readbackSha256 = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    } catch (error) {
      documentError = error instanceof Error ? error.message : String(error);
    }
  }

  const failedOutcome = (code, errorType, message) => {
    const lossReport = emptyLossReport();
    if (code === LOSS_CODES.corruptBlendFile) lossReport.corruptBlendFiles.push(blendPath);
    addLoss(lossReport, { code, severityType: 'Error', subjectType: 'Project', subject: blendPath, message });
    return {
      statusType: 'Failed',
      code: errorType,
      errorType,
      readback: document,
      readbackPath,
      lossReport,
      diagnostics: [diagnostic(code, message)],
      processResult: result,
      command,
      fileFormatType: header.formatType,
      durationMs: Date.now() - startedAt,
    };
  };

  if (result.cancelled) {
    return {
      statusType: 'Cancelled',
      code: 'Cancelled',
      readback: null,
      readbackPath,
      lossReport: emptyLossReport(),
      diagnostics: [diagnostic('ExecutionCancelled', 'the readback process was cancelled')],
      processResult: result,
      command,
      fileFormatType: header.formatType,
      durationMs: Date.now() - startedAt,
    };
  }
  if (result.timedOut) {
    return failedOutcome(LOSS_CODES.readbackFailed, 'ReadbackTimeout', `the readback process exceeded its ${String(options.timeoutMs ?? DEFAULT_READBACK_TIMEOUT_MS)} ms budget`);
  }
  if (header.formatType === 'Unknown' || header.formatType === 'Unreadable') {
    return failedOutcome(
      LOSS_CODES.corruptBlendFile,
      'CorruptBlendFile',
      'the file does not carry a Blender, zstd or gzip header; it is not a readable Blender project',
    );
  }
  if (document !== null && document.statusType === 'Failed') {
    const errorType = typeof document.errorType === 'string' ? document.errorType : 'ReadbackFailed';
    const code = errorType === 'CorruptBlendFile' ? LOSS_CODES.corruptBlendFile : LOSS_CODES.readbackFailed;
    const wrapped = failedOutcome(code, errorType, `the readback process refused the project (${errorType})`);
    wrapped.readback = document;
    for (const entry of Array.isArray(document.lossReport?.entries) ? document.lossReport.entries : []) {
      addLoss(wrapped.lossReport, entry);
    }
    return wrapped;
  }
  if (result.exitCode !== 0) {
    if (looksCorrupt(result.stderr) || document === null) {
      return failedOutcome(
        LOSS_CODES.corruptBlendFile,
        'CorruptBlendFile',
        `Blender could not open the project; the file is corrupt or truncated (exit ${String(result.exitCode)}): ${stderrTail(result.stderr)}`,
      );
    }
    return failedOutcome(LOSS_CODES.readbackFailed, 'ReadbackFailed', `the readback process exited ${String(result.exitCode)}: ${stderrTail(result.stderr)}`);
  }
  if (document === null) {
    return failedOutcome(
      LOSS_CODES.readbackFailed,
      'ReadbackDocumentMissing',
      `the readback process exited 0 but wrote no readback document${documentError === null ? '' : ` (${documentError})`}`,
    );
  }
  if (document.statusType !== 'Read') {
    return failedOutcome(LOSS_CODES.readbackFailed, 'ReadbackFailed', `the readback document reports ${String(document.statusType)}`);
  }
  const resolvedFile = document.filePath ? resolvePath(document.filePath) : null;
  if (resolvedFile === null || resolvedFile.toLowerCase() !== resolvePath(blendPath).toLowerCase()) {
    return failedOutcome(
      LOSS_CODES.corruptBlendFile,
      'BlendPathMismatch',
      `the readback process opened ${String(document.filePath)} instead of the requested project`,
    );
  }
  return {
    statusType: 'Readable',
    code: 'Read',
    readbackSha256,
    readback: document,
    readbackPath,
    lossReport: isPlainObject(document.lossReport) ? document.lossReport : emptyLossReport(),
    diagnostics: [],
    processResult: result,
    command,
    fileFormatType: header.formatType,
    durationMs: Date.now() - startedAt,
  };
}

// ---------------------------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------------------------

function buildFailure(statusType, code, message, extras = {}) {
  const lossReport = extras.lossReport ?? emptyLossReport();
  addLoss(lossReport, {
    code,
    severityType: 'Error',
    subjectType: extras.subjectType ?? 'Build',
    subject: extras.subject ?? 'build',
    message,
  });
  if (code === LOSS_CODES.unavailableRenderDevice && extras.deviceType) lossReport.unavailableDevices.push(extras.deviceType);
  if (code === LOSS_CODES.missingTextureDependency && extras.imageName) lossReport.missingTextures.push(extras.imageName);
  if (code === LOSS_CODES.corruptBlendFile && extras.projectPath) lossReport.corruptBlendFiles.push(extras.projectPath);
  return {
    statusType,
    code,
    buildSummary: extras.buildSummary ?? null,
    readback: extras.readback ?? null,
    readbackPath: extras.readbackPath ?? null,
    verification: extras.verification ?? null,
    lossReport,
    diagnostics: extras.diagnostics ?? [diagnostic(code, message)],
    commands: extras.commands ?? [],
    processResults: extras.processResults ?? [],
    ...extras.extra,
  };
}

/**
 * Build one isolated Blender project from a recipe and verify it independently.
 *
 * Returns `statusType` `Produced` only when the build process, the readback
 * process and the declarative comparison all agree. `Unavailable` means no
 * Blender executable was found; `Failed` carries the loss report.
 */
export async function executeBlenderBuild(options = {}) {
  const startedAt = Date.now();
  const startedAtUtc = new Date().toISOString();
  if (typeof options.outputDirectory !== 'string' || !isAbsolute(options.outputDirectory)) {
    throw new TypeError('executeBlenderBuild needs an absolute outputDirectory');
  }
  const runner = options.runner ?? createNodeProcessRunner();
  const commands = [];
  const processResults = [];

  let prepared;
  let declaration;
  try {
    prepared = prepareRecipeDocument(options);
    declaration = prepareDeclaration(options, prepared.recipe, prepared.recipeDigest);
  } catch (error) {
    const code = error instanceof RecipeValidationError ? error.code : 'RecipeInvalid';
    return buildFailure('Failed', code, error instanceof Error ? error.message : String(error), {
      subjectType: 'Recipe',
      subject: 'recipe',
      diagnostics: [diagnostic(code, error instanceof Error ? error.message : String(error))],
    });
  }
  const { recipe, resolved, recipeDigest } = prepared;

  const detection = detectBlenderBinary({ environment: options.environment, binaryPath: options.blenderPath });
  if (detection.statusType !== 'Found') {
    const message = detection.diagnostics[0]?.message ?? 'no Blender executable is available';
    return buildFailure('Unavailable', 'ToolMissing', message, {
      subjectType: 'Tool',
      subject: BLENDER_LOGICAL_ID,
      diagnostics: detection.diagnostics.length > 0 ? detection.diagnostics : [diagnostic('ToolMissing', message)],
      extra: { blenderDetection: detection, recipeDigest },
    });
  }

  const outputDirectory = options.outputDirectory;
  ensureDirectory(outputDirectory);
  const outputFileName = options.outputFileName ?? 'scene.blend';
  const targetPath = join(outputDirectory, outputFileName);
  const requestPath = join(outputDirectory, 'build-request.json');
  const summaryPath = join(outputDirectory, 'build-summary.json');
  const readbackPath = join(outputDirectory, 'readback.json');
  const buildId = `build-${recipeDigest.slice('sha256:'.length, 'sha256:'.length + 12)}`;

  let baseline = {
    baselineType: recipe.baseline.baselineType,
    sourcePath: null,
    sourceSha256: null,
    sourceBytes: 0,
    copiedToTarget: false,
  };
  if (recipe.baseline.baselineType === 'File') {
    const sourcePath = resolved.baseline.absolutePath;
    if (typeof sourcePath !== 'string' || !isAbsolute(sourcePath)) {
      return buildFailure('Failed', 'RecipeBaselinePath', 'the declared baseline project path is not absolute', {
        subjectType: 'Baseline',
        subject: 'baseline',
        extra: { recipeDigest },
      });
    }
    if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
      return buildFailure('Failed', 'BaselineMissing', 'the declared baseline project is not a readable file', {
        subjectType: 'Baseline',
        subject: sourcePath,
        extra: { recipeDigest },
      });
    }
    if (resolvePath(sourcePath).toLowerCase() === resolvePath(targetPath).toLowerCase()) {
      return buildFailure(
        'Failed',
        'BaselineOverwriteRefused',
        'the baseline project is the build target; a read only baseline must never be overwritten',
        { subjectType: 'Baseline', subject: sourcePath, extra: { recipeDigest } },
      );
    }
    baseline = {
      baselineType: 'File',
      sourcePath,
      sourceSha256: await sha256File(sourcePath),
      sourceBytes: fileBytesOf(sourcePath),
      copiedToTarget: true,
    };
    copyFileSync(sourcePath, targetPath);
    // The build opens the isolated copy, never the baseline itself. Its relative
    // asset references still resolve against the baseline directory, so the build
    // script rebases them onto the copy's directory before it saves.
    resolved.baseline.copyPath = targetPath;
  }

  const requestDocument = { requestVersion: REQUEST_VERSION, recipeDigest, buildId, targetPath, recipe: resolved };
  writeTextFile(requestPath, `${canonicalize(requestDocument)}\n`);
  rmSync(summaryPath, { force: true });

  const buildCommand = buildBlenderCommand({
    roleType: 'Build',
    blenderPath: detection.binaryPath,
    scriptPath: BUILD_SCRIPT,
    arguments: [requestPath, summaryPath],
    workingDirectory: outputDirectory,
  });
  commands.push({ roleType: buildCommand.roleType, executablePath: buildCommand.executablePath, argv: [...buildCommand.argv], shell: buildCommand.shell });
  const buildInvocation = await invoke(runner, buildCommand, {
    workingDirectory: outputDirectory,
    environment: options.environment,
    timeoutMs: options.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS,
    signal: options.signal ?? null,
  });
  const buildResult = buildInvocation.result;
  processResults.push({ roleType: 'Build', ...buildResult });

  let buildSummary = null;
  let buildSummaryError = null;
  if (existsSync(summaryPath)) {
    try {
      buildSummary = parseDocument(readFileSync(summaryPath));
    } catch (error) {
      buildSummaryError = error instanceof Error ? error.message : String(error);
    }
  }
  const failureMarker = findMarker(buildResult.stdout, BUILD_FAILURE_MARKER);

  if (buildResult.cancelled) {
    return buildFailure('Cancelled', 'Cancelled', 'the build process was cancelled', {
      commands,
      processResults,
      buildSummary,
      extra: { recipeDigest, blenderDetection: detection, baseline, targetPath },
    });
  }
  if (buildResult.timedOut) {
    return buildFailure(
      'Failed',
      'BuildTimeout',
      `the build process exceeded its ${String(options.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS)} ms budget`,
      { commands, processResults, buildSummary, extra: { recipeDigest, blenderDetection: detection, baseline, targetPath } },
    );
  }
  if (buildResult.exitCode !== 0 || buildSummary === null || buildSummary.statusType !== 'Built') {
    const errorType =
      (buildSummary !== null && typeof buildSummary.errorType === 'string' && buildSummary.errorType) ||
      (failureMarker !== null && typeof failureMarker.errorType === 'string' && failureMarker.errorType) ||
      'BuildFailed';
    const message =
      (buildSummary !== null && Array.isArray(buildSummary.diagnostics) && buildSummary.diagnostics[0]?.message) ||
      `the build process exited ${String(buildResult.exitCode)}: ${stderrTail(buildResult.stderr)}`;
    const lossReport = emptyLossReport();
    const code = mapBuildErrorToLoss(errorType);
    if (code === LOSS_CODES.unavailableRenderDevice) lossReport.unavailableDevices.push(recipe.render.deviceType);
    const result = buildFailure('Failed', code, message, {
      subjectType: 'Build',
      subject: buildSummary?.stage ?? 'build',
      lossReport,
      diagnostics: [diagnostic(code, message)],
      commands,
      processResults,
      buildSummary,
      extra: {
        recipeDigest,
        blenderDetection: detection,
        baseline,
        targetPath,
        errorType,
        deviceType: recipe.render.deviceType,
        buildStage: buildSummary?.stage ?? null,
        buildStderrTail: stderrTail(buildResult.stderr),
      },
    });
    if (errorType === 'MissingTextureDependency') {
      result.lossReport.missingTextures.push(buildSummary?.missingImageName ?? 'texture');
    }
    return result;
  }

  const targetBytes = fileBytesOf(targetPath);
  const targetSha256 = await sha256File(targetPath);
  if (buildSummary.targetSha256 !== targetSha256) {
    return buildFailure('Failed', 'BuildSummaryMismatch', 'the build summary reports a digest the saved project does not have', {
      subjectType: 'Project',
      subject: targetPath,
      commands,
      processResults,
      buildSummary,
      extra: { recipeDigest, blenderDetection: detection, baseline, targetSha256 },
    });
  }
  if (buildSummary.recipeDigest !== recipeDigest) {
    return buildFailure('Failed', 'BuildSummaryMismatch', 'the build summary reports a different recipe digest than the one submitted', {
      subjectType: 'Project',
      subject: targetPath,
      commands,
      processResults,
      buildSummary,
      extra: { recipeDigest, blenderDetection: detection, baseline, targetSha256 },
    });
  }

  const readbackRun = await readbackBlenderProject({
    blenderPath: detection.binaryPath,
    blendPath: targetPath,
    readbackPath,
    runner,
    environment: options.environment,
    timeoutMs: options.readbackTimeoutMs ?? DEFAULT_READBACK_TIMEOUT_MS,
    signal: options.signal ?? null,
  });
  if (readbackRun.command !== null) {
    commands.push({
      roleType: 'Readback',
      executablePath: readbackRun.command.executablePath,
      argv: [...readbackRun.command.argv],
      shell: readbackRun.command.shell,
    });
  }
  if (readbackRun.processResult !== null) processResults.push({ roleType: 'Readback', ...readbackRun.processResult });

  const baseExtras = {
    recipeDigest,
    blenderDetection: detection,
    baseline,
    buildSummary,
    readback: readbackRun.readback,
    readbackPath,
    commands,
    processResults,
    targetPath,
    targetBytes,
    targetSha256,
    targetSha256Verified: true,
  };
  if (readbackRun.statusType === 'Unavailable') {
    return buildFailure('Unavailable', 'ToolMissing', 'no Blender executable was available for the independent readback', {
      diagnostics: readbackRun.diagnostics,
      commands,
      processResults,
      buildSummary,
      extra: baseExtras,
    });
  }
  if (readbackRun.statusType !== 'Readable') {
    const lossReport = readbackRun.lossReport;
    const first = readbackRun.diagnostics[0] ?? diagnostic('ReadbackFailed', 'the independent readback failed');
    addLoss(lossReport, {
      code: first.code,
      severityType: 'Error',
      subjectType: 'Project',
      subject: targetPath,
      message: first.message,
    });
    return buildFailure('Failed', readbackRun.code, first.message, {
      lossReport,
      diagnostics: [first],
      buildSummary,
      readback: readbackRun.readback,
      readbackPath,
      commands,
      processResults,
      extra: baseExtras,
    });
  }

  const verification = verifyReadbackAgainstDeclaration(readbackRun.readback, declaration.expected, {
    recipeDigest: declaration.derived ? recipeDigest : undefined,
  });
  applyIntegrityChecks(verification, {
    targetPath,
    targetBytes,
    targetSha256,
    readback: readbackRun.readback,
  });

  const lossReport = verification.lossReport;
  const produced = verification.statusType === 'Verified';
  const failedCodes = lossReport.entries.filter((entry) => entry.severityType === 'Error').map((entry) => entry.code);
  return {
    statusType: produced ? 'Produced' : 'Failed',
    code: produced ? 'Verified' : 'VerificationFailed',
    buildId,
    recipeDigest,
    declarationDerived: declaration.derived,
    readbackSha256: readbackRun.readbackSha256,
    baseline,
    blenderDetection: detection,
    targetPath,
    targetBytes,
    targetSha256,
    targetSha256Verified: true,
    buildSummary,
    readback: readbackRun.readback,
    readbackPath,
    verification,
    lossReport,
    diagnostics: produced ? [] : lossReport.entries.filter((entry) => entry.severityType === 'Error').map((entry) => diagnostic(entry.code, `${entry.subject}: ${entry.message}`)),
    failedCodes,
    commands,
    processResults,
    startedAtUtc,
    completedAtUtc: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
  };
}

function mapBuildErrorToLoss(errorType) {
  switch (errorType) {
    case 'MissingTextureDependency':
    case 'TexturePackFailed':
      return LOSS_CODES.missingTextureDependency;
    case 'UnavailableRenderDevice':
    case 'CyclesAddonUnavailable':
      return LOSS_CODES.unavailableRenderDevice;
    case 'CorruptBlendFile':
    case 'BaselineMissing':
      return LOSS_CODES.corruptBlendFile;
    default:
      return errorType;
  }
}

/**
 * Add the byte identity checks the declaration cannot express.
 *
 * A readback that opened a different file, or a file whose bytes differ from the
 * ones the build reported, proves nothing about the build even if every declared
 * name is present.
 */
function applyIntegrityChecks(verification, facts) {
  const lossReport = verification.lossReport;
  const readback = facts.readback;
  const push = (code, subject, message, passed) => {
    verification.checks.push({ code, statusType: passed ? 'Passed' : 'Failed', subject, message });
  };
  const openedPath = typeof readback.filePath === 'string' ? resolvePath(readback.filePath) : null;
  const samePath = openedPath !== null && openedPath.toLowerCase() === resolvePath(facts.targetPath).toLowerCase();
  push('BlendPathMismatch', 'readback.filePath', samePath ? 'the readback opened the built project' : `the readback opened ${String(readback.filePath)}`, samePath);
  if (!samePath) {
    addLoss(lossReport, {
      code: 'BlendPathMismatch',
      severityType: 'Error',
      subjectType: 'Project',
      subject: facts.targetPath,
      message: 'the independent process opened a different project than the one that was built',
    });
  }
  const sameBytes = readback.fileSha256 === facts.targetSha256;
  push('BlendContentMismatch', 'readback.fileSha256', sameBytes ? 'the opened bytes are the built bytes' : `the readback hashes ${String(readback.fileSha256)}`, sameBytes);
  if (!sameBytes) {
    addLoss(lossReport, {
      code: 'BlendContentMismatch',
      severityType: 'Error',
      subjectType: 'Project',
      subject: facts.targetPath,
      message: 'the opened project bytes are not the bytes the build reported',
    });
  }
  const sameLength = readback.fileBytes === facts.targetBytes;
  push('BlendLengthMismatch', 'readback.fileBytes', sameLength ? 'the opened length matches' : `the readback reports ${String(readback.fileBytes)} bytes`, sameLength);
  if (!sameLength) {
    addLoss(lossReport, {
      code: 'BlendLengthMismatch',
      severityType: 'Error',
      subjectType: 'Project',
      subject: facts.targetPath,
      message: 'the opened project length differs from the built file',
    });
  }
  verification.statusType = lossReport.entries.some((entry) => entry.severityType === 'Error') ? 'Failed' : 'Verified';
  verification.failedCount = verification.checks.filter((entry) => entry.statusType === 'Failed').length;
  verification.passedCount = verification.checks.filter((entry) => entry.statusType === 'Passed').length;
  verification.checkCount = verification.checks.length;
}

// ---------------------------------------------------------------------------------------------
// Executor protocol adapter
// ---------------------------------------------------------------------------------------------

function valueAsDocument(value, label) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) throw new TypeError(`${label} must be a protocol Value`);
  if (value.storageType !== 'Inline') throw new TypeError(`${label} must carry an Inline value`);
  const payload = value.value;
  if (isPlainObject(payload)) return payload;
  if (typeof payload === 'string') return JSON.parse(payload);
  throw new TypeError(`${label} must carry an object or a JSON text`);
}

function compactVerification(verification) {
  return {
    statusType: verification.statusType,
    checkCount: verification.checkCount,
    passedCount: verification.passedCount,
    failedCount: verification.failedCount,
    warningCount: verification.warningCount,
    lossCodes: [...new Set(verification.lossReport.entries.map((entry) => entry.code))],
    lossReport: verification.lossReport,
    verifiedAtUtc: verification.verifiedAtUtc,
  };
}

/**
 * Adapt the build/readback mechanism to the C01/C09 `Executor` interface.
 *
 * The executor never reads the host's private state: it receives the recipe as an
 * `ExecuteRequest` input, writes into the attempt's own workspace, and returns an
 * `Outcome`. The full readback document is a content addressed artifact because a
 * large enumeration does not belong in a transport frame.
 */
export function createBlenderSessionExecutor(options = {}) {
  const runner = options.runner ?? createNodeProcessRunner();
  const manifest =
    options.manifest ??
    canonicalDigest({
      plugin: PROJECT_NAME,
      version: PROJECT_VERSION,
      protocol: PROTOCOL_NAME,
      offerId: OFFER_ID,
      processes: ['build_scene.py', 'readback_scene.py'],
    });
  const maxFrameBytes = options.maxFrameBytes ?? 1024 * 1024;
  const workspaceRootOf = (request) => {
    if (typeof options.workspaceRootOf === 'function') return options.workspaceRootOf(request);
    if (typeof options.workspaceRoot === 'string' && isAbsolute(options.workspaceRoot)) return options.workspaceRoot;
    const fromEnvironment = options.environment?.MAHO_WORKSPACE_ROOT ?? process.env.MAHO_WORKSPACE_ROOT;
    return typeof fromEnvironment === 'string' && isAbsolute(fromEnvironment) ? fromEnvironment : null;
  };
  let active = null;

  const progress = (helpers, completed, total, message) => {
    if (helpers && typeof helpers.progress === 'function') {
      helpers.progress({ attemptId: helpers.attemptId, completed, total, message });
    }
  };

  return Object.freeze({
    manifest,
    offerId: OFFER_ID,
    maxFrameBytes,

    async hello(request) {
      const offered = Array.isArray(request?.protocols) ? request.protocols : [];
      const protocol = offered.includes(PROTOCOL_NAME) ? PROTOCOL_NAME : PROTOCOL_NAME;
      const frameLimit = Number.isSafeInteger(request?.maxFrameBytes) ? Math.min(request.maxFrameBytes, maxFrameBytes) : maxFrameBytes;
      return { protocol, features: [], maxFrameBytes: frameLimit, manifest };
    },

    async probe(offerId) {
      const detection = detectBlenderBinary({ environment: options.environment, binaryPath: options.blenderPath });
      if (detection.statusType !== 'Found') {
        return {
          offerId,
          availabilityType: 'Unavailable',
          environment: canonicalDigest({ logicalId: BLENDER_LOGICAL_ID, availabilityType: 'Unavailable' }),
          diagnostics: detection.diagnostics.map((entry) => ({ code: entry.code, severityType: 'Error', message: entry.message })),
        };
      }
      let executableDigest;
      try {
        executableDigest = await sha256File(detection.binaryPath);
      } catch {
        return {
          offerId,
          availabilityType: 'Unavailable',
          environment: canonicalDigest({ logicalId: BLENDER_LOGICAL_ID, availabilityType: 'Unavailable' }),
          diagnostics: [diagnostic('ToolUnreadable', 'the Blender executable could not be hashed')],
        };
      }
      return {
        offerId,
        availabilityType: 'Ready',
        environment: canonicalDigest({
          logicalId: BLENDER_LOGICAL_ID,
          availabilityType: 'Ready',
          binaryName: detection.binaryName,
          executableDigest,
          sourceType: detection.sourceType,
        }),
        diagnostics: [],
      };
    },

    async execute(request, helpers) {
      const attemptId = request?.workspace?.attemptId;
      // This plugin only ever produces an isolated candidate. A Publish (or any
      // other effect) reaching it means the host bound the wrong provider, and
      // publishing is not a capability this layer has.
      if (request?.invocation?.effectType !== 'Compute') {
        return {
          statusType: 'Failed',
          diagnostics: [
            diagnostic(
              'UnsupportedEffectType',
              `the native session produces isolated candidates only; it does not implement the ${String(request?.invocation?.effectType)} effect`,
            ),
          ],
        };
      }
      const controller = new AbortController();
      active = { attemptId, controller, controlType: null };
      try {
        let recipeDocument;
        let expectedDocument;
        try {
          recipeDocument = valueAsDocument(request?.invocation?.inputs?.recipe, 'inputs.recipe');
          expectedDocument = valueAsDocument(request?.invocation?.inputs?.expected, 'inputs.expected');
        } catch (error) {
          return { statusType: 'Failed', diagnostics: [diagnostic('ExecutorInputInvalid', error instanceof Error ? error.message : String(error))] };
        }
        if (recipeDocument === null) {
          return { statusType: 'Failed', diagnostics: [diagnostic('ExecutorInputInvalid', 'the execute request carries no recipe input')] };
        }
        const workspaceRoot = workspaceRootOf(request);
        if (workspaceRoot === null) {
          return { statusType: 'Failed', diagnostics: [diagnostic('WorkspaceRootMissing', 'the executor has no workspace root to write the attempt into')] };
        }
        let staging;
        try {
          staging = assertRelativePath(request?.workspace?.staging ?? 'staging', 'workspace.staging');
        } catch (error) {
          return { statusType: 'Failed', diagnostics: [diagnostic('WorkspacePath', error instanceof Error ? error.message : String(error))] };
        }
        const outputDirectory = join(workspaceRoot, ...staging.split('/'), 'blender');
        progress(helpers, 0, 3, 'validating the recipe');
        progress(helpers, 1, 3, 'building the native project');
        const outcome = await executeBlenderBuild({
          recipe: recipeDocument,
          expected: expectedDocument,
          outputDirectory,
          outputFileName: 'scene.blend',
          recipeDirectory: options.recipeDirectory,
          runner,
          blenderPath: options.blenderPath,
          environment: options.environment,
          timeoutMs: options.timeoutMs,
          readbackTimeoutMs: options.readbackTimeoutMs,
          signal: controller.signal,
        });
        if (active !== null && active.controlType !== null) {
          return active.controlType === 'suspend'
            ? { statusType: 'Suspended', diagnostics: [diagnostic('ExecutionSuspended', 'the attempt was suspended on request', 'Warning')] }
            : { statusType: 'Cancelled', diagnostics: [diagnostic('ExecutionCancelled', 'the attempt was cancelled on request', 'Warning')] };
        }
        if (outcome.statusType === 'Unavailable') {
          return {
            statusType: 'Failed',
            diagnostics: [diagnostic('ToolMissing', outcome.diagnostics[0]?.message ?? 'no Blender executable is available')],
          };
        }
        if (outcome.statusType !== 'Produced') {
          return {
            statusType: 'Failed',
            diagnostics: (outcome.diagnostics.length > 0 ? outcome.diagnostics : [diagnostic('BlenderBuildFailed', 'the native project build failed')]).map(
              (entry) => ({ code: entry.code, severityType: entry.severityType ?? 'Error', message: entry.message }),
            ),
          };
        }
        progress(helpers, 2, 3, 'sealing the native project artifact');
        let artifact, readbackArtifact;
        try {
          artifact = await sealArtifact(workspaceRoot, staging, outcome.targetPath, outcome.targetSha256, []);
          readbackArtifact = await sealArtifact(workspaceRoot, staging, outcome.readbackPath, outcome.readbackSha256, [artifact.content]);
        } catch (error) {
          return { statusType: 'Failed', diagnostics: [diagnostic('ArtifactSealFailed', error.message)] };
        }
        progress(helpers, 3, 3, 'verified');
        return {
          statusType: 'Produced',
          artifacts: [artifact, readbackArtifact],
          outputs: {
            project: { type: TYPE_REFERENCES.project, storageType: 'Artifact', artifact },
            readback: { type: TYPE_REFERENCES.readback, storageType: 'Artifact', artifact: readbackArtifact },
            verification: {
              type: TYPE_REFERENCES.verification,
              storageType: 'Inline',
              value: compactVerification(outcome.verification),
            },
          },
          diagnostics: [],
        };
      } finally {
        if (active !== null && active.attemptId === attemptId) active = null;
      }
    },

    async suspend(request) {
      if (active === null || active.attemptId !== request?.attemptId) return { received: false };
      active.controlType = 'suspend';
      active.controller.abort(new Error('suspend'));
      return { received: true };
    },

    async cancel(request) {
      if (active === null || active.attemptId !== request?.attemptId) return { received: false };
      active.controlType = 'cancel';
      active.controller.abort(new Error('cancel'));
      return { received: true };
    },
  });
}

async function sealArtifact(workspaceRoot, staging, sourcePath, content, dependencies) {
  // The address belongs to the verified revision, even if staging changed after readback.
  if (await sha256File(sourcePath) !== content) {
    throw new Error('the staged file changed after independent readback');
  }
  const relativePath = `${staging}/sha256/${content.slice('sha256:'.length)}`;
  const target = join(workspaceRoot, ...relativePath.split('/'));
  ensureDirectory(join(target, '..'));
  if (resolvePath(sourcePath).toLowerCase() !== resolvePath(target).toLowerCase()) {
    copyFileSync(sourcePath, target);
  }
  const copied = await sha256File(target);
  if (copied !== content) {
    throw new Error('the sealed artifact does not hash to its content address');
  }
  return { content, bytes: fileBytesOf(target), dependencies: [...dependencies].sort() };
}

export { detectBlenderBinary, buildBlenderCommand, createNodeProcessRunner, sha256File };
export { DECLARATION_SCHEMA_VERSION, LOSS_CODES };
