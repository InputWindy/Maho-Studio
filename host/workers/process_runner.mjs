// Managed child processes for the host worker layer.
//
// Everything a plugin process needs before it may start is decided here:
//
//   1. the executable comes from the private local binding, never from a caller
//      supplied path, and its current bytes are re-hashed with C02's
//      detectBindingDrift before the spawn (ToolBindingDrift);
//   2. the argument vector is assembled from a declared template plus named
//      parameter values. A raw command line, a raw argv array, `shell: true` or
//      an unknown template id is refused (ArbitraryCommandLine) because the
//      model must never be able to name a program or splice arguments;
//   3. the process is started with spawn(executable, argv, { shell: false }), so
//      there is no command interpreter in the path on any platform;
//   4. only the process this call created is tracked. Cancellation and timeout
//      terminate that PID's own tree (taskkill /PID <pid> /T /F on Windows, a
//      process group kill elsewhere) and never a process matched by image name.
//
// The runner also produces the structured receipt the worker host needs: exit
// status, wall clock duration, exact stdout/stderr byte counts, channel tagged
// log entries with timestamps, and measured (never estimated) memory and CPU
// samples.

import { spawn } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { basename, isAbsolute, join, relative } from 'node:path';
import { detectBindingDrift } from '../../environment/discovery/binding_store.mjs';
import { sha256FileSync } from '../../environment/discovery/digest.mjs';
import { isExpired } from '../../src/coordination/support.mjs';
import { isValidDigest, isValidId, isValidUtcTime } from '../../src/core/validators.mjs';
import { sampleProcess, summarizeSamples } from './resource_sampler.mjs';

export const WORKER_DIAGNOSTIC_CODES = Object.freeze({
  toolNotBound: 'ToolNotBound',
  toolBindingDrift: 'ToolBindingDrift',
  arbitraryCommandLine: 'ArbitraryCommandLine',
  unsupportedExecutable: 'UnsupportedExecutable',
  invalidTemplate: 'InvalidArgumentTemplate',
  invalidArgument: 'InvalidArgumentValue',
  allowedRootRequired: 'AllowedRootRequired',
  invalidWorkingDirectory: 'InvalidWorkingDirectory',
  invalidEnvironment: 'InvalidEnvironment',
  authorizationRefused: 'AuthorizationRefused',
  invalidProcessRequest: 'InvalidProcessRequest',
  spawnFailed: 'ProcessSpawnFailed',
});

// Fields that would let a caller name a program or splice a command line. Their
// presence is refused outright instead of being ignored, so an attempt to smuggle
// a shell invocation is visible in the diagnostic rather than silently dropped.
const FORBIDDEN_REQUEST_FIELDS = Object.freeze([
  'command',
  'commandLine',
  'cmd',
  'shell',
  'args',
  'argv',
  'argsLine',
  'rawCommand',
  'rawArgs',
  'script',
  'executablePath',
  'execPath',
  'sh',
  'powershell',
  'bash',
]);

export const ARGUMENT_TYPES = Object.freeze(['AbsolutePath', 'Identifier', 'Integer', 'Text']);

const SCRIPT_EXTENSIONS = Object.freeze(['.cmd', '.bat', '.ps1', '.com']);

const DEFAULT_ENV_ALLOW_LIST = Object.freeze([
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'LANG',
  'LC_ALL',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
]);

export const DEFAULT_LOG_ENTRY_LIMIT = 2000;

export class WorkerError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'WorkerError';
    this.code = code;
    this.reasonType = options.reasonType === undefined ? null : options.reasonType;
    this.details = options.details === undefined ? null : options.details;
  }
}

function fail(code, message, options) {
  throw new WorkerError(code, message, options);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function has(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

// ---------------------------------------------------------------------------------------------
// Binding recheck and authorization
// ---------------------------------------------------------------------------------------------

export function findBoundTool(binding, logicalId) {
  if (!isPlainObject(binding) || !Array.isArray(binding.tools)) {
    fail(WORKER_DIAGNOSTIC_CODES.toolNotBound, 'A private tool binding with a tools array is required before a process may start');
  }
  if (!isValidId(logicalId)) {
    fail(WORKER_DIAGNOSTIC_CODES.toolNotBound, 'logicalId must be an ASCII identifier naming a bound tool');
  }
  const tool = binding.tools.find((entry) => entry !== null && typeof entry === 'object' && entry.logicalId === logicalId);
  if (tool === undefined) {
    fail(WORKER_DIAGNOSTIC_CODES.toolNotBound, `The tool "${logicalId}" is not present in the private binding`, {
      reasonType: 'ToolNotBound',
      details: { logicalId },
    });
  }
  return tool;
}

/**
 * Re-hash the executable and refuse on any drift.
 *
 * detectBindingDrift is C02's own comparison: a fresh SHA-256 of the bytes on disk
 * against the digest stored when the environment was probed. A same-path
 * upgrade, a downgrade or a re-build is all `ExecutableChanged`.
 */
export function assertBindingUnchanged(binding, tool, options = {}) {
  const drift = detectBindingDrift(binding);
  const entry = drift.tools.find((candidate) => candidate.logicalId === tool.logicalId);
  if (entry === undefined) {
    fail(WORKER_DIAGNOSTIC_CODES.toolBindingDrift, `The binding carries no digest record for "${tool.logicalId}"`, {
      reasonType: 'NotRecorded',
      details: { logicalId: tool.logicalId, driftStatusType: drift.statusType },
    });
  }
  if (entry.driftType !== 'Unchanged') {
    fail(
      WORKER_DIAGNOSTIC_CODES.toolBindingDrift,
      `The executable bound to "${tool.logicalId}" no longer matches its recorded digest (${entry.driftType}); re-probe the environment before reusing the binding`,
      {
        reasonType: entry.driftType,
        details: {
          logicalId: tool.logicalId,
          driftType: entry.driftType,
          storedDigest: entry.storedDigest,
          currentDigest: entry.currentDigest,
          driftStatusType: drift.statusType,
        },
      },
    );
  }
  const executablePath = tool.executablePath;
  if (typeof executablePath !== 'string' || executablePath.length === 0 || !isAbsolute(executablePath)) {
    fail(WORKER_DIAGNOSTIC_CODES.toolNotBound, `The binding for "${tool.logicalId}" has no absolute executable path`);
  }
  let stats;
  try {
    stats = statSync(executablePath);
  } catch {
    fail(WORKER_DIAGNOSTIC_CODES.toolBindingDrift, `The executable bound to "${tool.logicalId}" is no longer readable`, {
      reasonType: 'Missing',
      details: { logicalId: tool.logicalId },
    });
  }
  if (!stats.isFile()) {
    fail(WORKER_DIAGNOSTIC_CODES.toolBindingDrift, `The bound executable for "${tool.logicalId}" is not a regular file`, {
      reasonType: 'Missing',
      details: { logicalId: tool.logicalId },
    });
  }
  const extension = basename(executablePath).toLowerCase();
  for (const suffix of SCRIPT_EXTENSIONS) {
    if (extension.endsWith(suffix)) {
      fail(
        WORKER_DIAGNOSTIC_CODES.unsupportedExecutable,
        `The bound executable for "${tool.logicalId}" is a ${suffix} shim; launching it would require a command interpreter`,
        { reasonType: 'ScriptShim', details: { logicalId: tool.logicalId } },
      );
    }
  }
  // The drift check and the spawn are two syscalls apart: re-hash once more so the
  // bytes that are about to be executed are the bytes that were recorded.
  if (options.recheck !== false) {
    let current = null;
    try {
      current = sha256FileSync(executablePath);
    } catch {
      current = null;
    }
    if (current === null || current !== tool.executableDigest) {
      fail(
        WORKER_DIAGNOSTIC_CODES.toolBindingDrift,
        `The executable bound to "${tool.logicalId}" changed between the drift check and the spawn`,
        {
          reasonType: 'RehashMismatch',
          details: { logicalId: tool.logicalId, storedDigest: tool.executableDigest ?? null, currentDigest: current },
        },
      );
    }
  }
  return { tool, driftStatusType: drift.statusType, checkedAt: drift.checkedAt };
}

function assertProviderEqual(left, right) {
  return (
    isPlainObject(left) &&
    isPlainObject(right) &&
    left.manifest === right.manifest &&
    left.packageDigest === right.packageDigest &&
    left.offerId === right.offerId &&
    left.environment === right.environment
  );
}

/**
 * Authorization gate for one attempt.
 *
 * A Grant only ever covers one attempt (PROTOCOL.md section 3): the run, the task,
 * the provider and the permission list must all match, and the grant must not have
 * expired. `grant.subject` binds the resolved inputs and the review decisions; that
 * recomputation needs the host policy and belongs to the runtime dispatcher, so it
 * is checked there, not here.
 */
export function authorizeExecution(options = {}) {
  const { grant, attempt, provider, requiredPermission, now } = options;
  if (!isPlainObject(grant)) {
    return refuse('No Grant was supplied for this attempt');
  }
  const required = ['grantId', 'runId', 'taskId', 'provider', 'subject', 'permissions', 'expiresAt', 'issuerId'];
  for (const key of required) {
    if (!has(grant, key)) return refuse(`The Grant is missing "${key}"`);
  }
  if (!isValidId(grant.grantId)) return refuse('The Grant identifier is not a valid id');
  if (!isValidId(grant.issuerId)) return refuse('The Grant issuer is not a valid id');
  if (!isValidDigest(grant.subject)) return refuse('The Grant subject is not a digest');
  if (!isValidUtcTime(grant.expiresAt)) return refuse('The Grant expiry is not a UTC millisecond timestamp');
  if (!Array.isArray(grant.permissions) || !grant.permissions.every((entry) => isValidId(entry))) {
    return refuse('The Grant permissions must be an array of ids');
  }
  if (!isPlainObject(attempt) || !isValidId(attempt.runId) || !isValidId(attempt.taskId) || !isValidId(attempt.attemptId)) {
    return refuse('The attempt identity is not valid');
  }
  if (grant.runId !== attempt.runId) return refuse('The Grant belongs to a different run', 'GrantRunMismatch');
  if (grant.taskId !== attempt.taskId) return refuse('The Grant belongs to a different task', 'GrantTaskMismatch');
  if (!assertProviderEqual(grant.provider, provider)) {
    return refuse('The Grant names a different provider', 'GrantProviderMismatch');
  }
  if (typeof requiredPermission !== 'string' || !isValidId(requiredPermission)) {
    return refuse('The host policy did not name a permission for this invocation', 'PermissionNotDeclared');
  }
  if (!grant.permissions.includes(requiredPermission)) {
    return refuse(`The Grant does not carry "${requiredPermission}"`, 'GrantPermissionMissing');
  }
  const currentTime = typeof now === 'function' ? now() : now;
  if (isExpired(grant.expiresAt, currentTime instanceof Date ? currentTime.toISOString() : String(currentTime))) {
    return refuse('The Grant has expired', 'GrantExpired');
  }
  return { statusType: 'Ok', grantId: grant.grantId, requiredPermission };

  function refuse(message, reasonType = 'GrantInvalid') {
    return {
      statusType: 'Rejected',
      code: WORKER_DIAGNOSTIC_CODES.authorizationRefused,
      reasonType,
      message,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Argument templates
// ---------------------------------------------------------------------------------------------

export const DEFAULT_ARGV_TEMPLATES = Object.freeze({
  // A plugin process is always `executable <entry point>`: one host supplied
  // script path, no free form arguments, no interpreter flags.
  'plugin-entry': Object.freeze({
    templateId: 'plugin-entry',
    fixedArgs: Object.freeze([]),
    parameters: Object.freeze([
      Object.freeze({ name: 'entryPoint', argumentType: 'AbsolutePath' }),
    ]),
  }),
});

export function validateArgvTemplate(template, label = 'template') {
  if (!isPlainObject(template)) fail(WORKER_DIAGNOSTIC_CODES.invalidTemplate, `${label} must be an object`);
  for (const key of Object.keys(template)) {
    if (!['templateId', 'fixedArgs', 'parameters'].includes(key)) {
      fail(WORKER_DIAGNOSTIC_CODES.invalidTemplate, `${label} carries the unknown member "${key}"`);
    }
  }
  if (!isValidId(template.templateId)) fail(WORKER_DIAGNOSTIC_CODES.invalidTemplate, `${label}.templateId must be an ASCII identifier`);
  if (!Array.isArray(template.fixedArgs)) fail(WORKER_DIAGNOSTIC_CODES.invalidTemplate, `${label}.fixedArgs must be an array`);
  for (const [index, entry] of template.fixedArgs.entries()) {
    if (typeof entry !== 'string' || entry.includes('\u0000')) {
      fail(WORKER_DIAGNOSTIC_CODES.invalidTemplate, `${label}.fixedArgs[${index}] must be a string without NUL`);
    }
  }
  if (!Array.isArray(template.parameters)) fail(WORKER_DIAGNOSTIC_CODES.invalidTemplate, `${label}.parameters must be an array`);
  const names = new Set();
  for (const [index, parameter] of template.parameters.entries()) {
    const where = `${label}.parameters[${index}]`;
    if (!isPlainObject(parameter)) fail(WORKER_DIAGNOSTIC_CODES.invalidTemplate, `${where} must be an object`);
    for (const key of Object.keys(parameter)) {
      if (!['name', 'argumentType', 'maxLength', 'min', 'max', 'allowLeadingDash'].includes(key)) {
        fail(WORKER_DIAGNOSTIC_CODES.invalidTemplate, `${where} carries the unknown member "${key}"`);
      }
    }
    if (!isValidId(parameter.name)) fail(WORKER_DIAGNOSTIC_CODES.invalidTemplate, `${where}.name must be an ASCII identifier`);
    if (names.has(parameter.name)) fail(WORKER_DIAGNOSTIC_CODES.invalidTemplate, `${where}.name repeats "${parameter.name}"`);
    names.add(parameter.name);
    if (!ARGUMENT_TYPES.includes(parameter.argumentType)) {
      fail(WORKER_DIAGNOSTIC_CODES.invalidTemplate, `${where}.argumentType must be one of ${ARGUMENT_TYPES.join(', ')}`);
    }
  }
  return template;
}

function isInsideRoot(root, candidate) {
  const rest = relative(root, candidate);
  return rest === '' || (!rest.startsWith('..') && !isAbsolute(rest));
}

function resolveAllowedRoot(root, label) {
  if (typeof root !== 'string' || root.length === 0 || !isAbsolute(root)) {
    fail(WORKER_DIAGNOSTIC_CODES.allowedRootRequired, `${label} must be an absolute directory`);
  }
  let stats;
  try {
    stats = statSync(root);
  } catch {
    fail(WORKER_DIAGNOSTIC_CODES.allowedRootRequired, `${label} is not readable`);
  }
  if (!stats.isDirectory()) fail(WORKER_DIAGNOSTIC_CODES.allowedRootRequired, `${label} is not a directory`);
  return root;
}

function argumentValue(parameter, value, context) {
  const label = `parameter "${parameter.name}"`;
  switch (parameter.argumentType) {
    case 'AbsolutePath': {
      if (typeof value !== 'string' || value.length === 0) fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} must be a path`);
      if (value.includes('\u0000')) fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} contains a NUL character`);
      if (!isAbsolute(value)) fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} must be absolute`);
      if (context.allowedRoots.length === 0) {
        fail(WORKER_DIAGNOSTIC_CODES.allowedRootRequired, `${label} needs at least one allowed root`);
      }
      let realValue;
      let realRoots;
      try {
        realValue = realpathSync(value);
        realRoots = context.allowedRoots.map((root) => realpathSync(root));
      } catch {
        fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} does not exist or is not readable`);
      }
      if (!realRoots.some((root) => isInsideRoot(root, realValue))) {
        fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} is outside every allowed root`, {
          reasonType: 'OutsideAllowedRoot',
          details: { name: parameter.name },
        });
      }
      let stats;
      try {
        stats = statSync(realValue);
      } catch {
        fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} is not readable`);
      }
      if (!stats.isFile()) fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} is not a regular file`);
      return realValue;
    }
    case 'Identifier': {
      if (!isValidId(value)) fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} must be an ASCII identifier`);
      return value;
    }
    case 'Integer': {
      const text = typeof value === 'number' ? String(value) : value;
      if (typeof text !== 'string' || !/^-?(?:0|[1-9]\d*)$/.test(text)) {
        fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} must be an integer`);
      }
      const parsed = Number(text);
      if (!Number.isSafeInteger(parsed)) fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} is outside the safe integer range`);
      const minimum = parameter.min ?? -Number.MAX_SAFE_INTEGER;
      const maximum = parameter.max ?? Number.MAX_SAFE_INTEGER;
      if (parsed < minimum || parsed > maximum) {
        fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} must be between ${minimum} and ${maximum}`);
      }
      return text;
    }
    case 'Text': {
      if (typeof value !== 'string') fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} must be a string`);
      if (value.includes('\u0000')) fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} contains a NUL character`);
      const maxLength = parameter.maxLength ?? 1024;
      if (value.length > maxLength) fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} is longer than ${maxLength} characters`);
      if (value.startsWith('-') && parameter.allowLeadingDash !== true) {
        fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `${label} may not start with "-"; it would be parsed as a separate flag`);
      }
      return value;
    }
    default:
      fail(WORKER_DIAGNOSTIC_CODES.invalidTemplate, `${label} has an unsupported argument type`);
      return null;
  }
}

function buildArgumentVector(template, parameters, context) {
  if (!isPlainObject(parameters)) {
    fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, 'parameters must be an object of named argument values');
  }
  const declared = new Set(template.parameters.map((parameter) => parameter.name));
  for (const key of Object.keys(parameters)) {
    if (!declared.has(key)) {
      fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `The template "${template.templateId}" does not declare the parameter "${key}"`, {
        reasonType: 'UndeclaredParameter',
      });
    }
  }
  const argv = template.fixedArgs.map((entry) => entry);
  for (const parameter of template.parameters) {
    if (!has(parameters, parameter.name)) {
      fail(WORKER_DIAGNOSTIC_CODES.invalidArgument, `The template "${template.templateId}" requires the parameter "${parameter.name}"`, {
        reasonType: 'MissingParameter',
      });
    }
    argv.push(argumentValue(parameter, parameters[parameter.name], context));
  }
  return argv;
}

// ---------------------------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------------------------

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function buildEnvironment(baseEnvironment, allowList, extraEnvironment = {}) {
  const allowed = new Set(allowList);
  const environment = {};
  for (const name of allowed) {
    if (isPlainObject(baseEnvironment) && typeof baseEnvironment[name] === 'string') {
      environment[name] = baseEnvironment[name];
    }
  }
  for (const [name, value] of Object.entries(extraEnvironment)) {
    if (!ENVIRONMENT_NAME.test(name)) {
      fail(WORKER_DIAGNOSTIC_CODES.invalidEnvironment, `The environment name "${name}" is not a portable variable name`);
    }
    if (typeof value !== 'string') {
      fail(WORKER_DIAGNOSTIC_CODES.invalidEnvironment, `The environment value for "${name}" must be a string`);
    }
    if (value.includes('\u0000')) {
      fail(WORKER_DIAGNOSTIC_CODES.invalidEnvironment, `The environment value for "${name}" contains a NUL character`);
    }
    if (value.length > 32768) {
      fail(WORKER_DIAGNOSTIC_CODES.invalidEnvironment, `The environment value for "${name}" is longer than 32768 characters`);
    }
    environment[name] = value;
  }
  return environment;
}

// ---------------------------------------------------------------------------------------------
// Managed process
// ---------------------------------------------------------------------------------------------

function resolveWorkingDirectory(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0 || !isAbsolute(cwd)) {
    fail(WORKER_DIAGNOSTIC_CODES.invalidWorkingDirectory, 'The working directory must be an absolute path');
  }
  let stats;
  try {
    stats = statSync(cwd);
  } catch {
    fail(WORKER_DIAGNOSTIC_CODES.invalidWorkingDirectory, 'The working directory is not readable');
  }
  if (!stats.isDirectory()) fail(WORKER_DIAGNOSTIC_CODES.invalidWorkingDirectory, 'The working directory is not a directory');
  return cwd;
}

function resolveTaskkillPath() {
  const systemRoot = process.env.SystemRoot || process.env.windir;
  if (typeof systemRoot === 'string' && systemRoot.length > 0) {
    const candidate = join(systemRoot, 'System32', 'taskkill.exe');
    if (existsSync(candidate)) return candidate;
  }
  return 'taskkill';
}

function assertNoRawCommand(request) {
  for (const field of FORBIDDEN_REQUEST_FIELDS) {
    if (has(request, field)) {
      fail(
        WORKER_DIAGNOSTIC_CODES.arbitraryCommandLine,
        `The request carries "${field}". A managed process is started from a bound executable plus a declared argument template; raw command lines, raw argument arrays and shell execution are refused`,
        { reasonType: 'RawCommandLine', details: { field } },
      );
    }
  }
}

function nowMilliseconds() {
  return Number(process.hrtime.bigint() / 1000000n);
}

/**
 * Start one managed process.
 *
 * Throws WorkerError before any process is created when the binding drifted, the
 * request names a raw command line, the template or its arguments are invalid, or
 * the working directory and environment cannot be prepared.
 */
export function startManagedProcess(request, options = {}) {
  if (!isPlainObject(request)) {
    fail(WORKER_DIAGNOSTIC_CODES.invalidProcessRequest, 'startManagedProcess expects a request object');
  }
  assertNoRawCommand(request);

  const binding = request.binding ?? options.binding;
  const logicalId = request.logicalId;
  const tool = findBoundTool(binding, logicalId);
  const bindingCheck = assertBindingUnchanged(binding, tool, { recheck: request.recheckDigest !== false });

  const templates = { ...DEFAULT_ARGV_TEMPLATES, ...(options.templates ?? {}) };
  const templateId = request.templateId;
  if (typeof templateId !== 'string' || !has(templates, templateId)) {
    fail(WORKER_DIAGNOSTIC_CODES.invalidTemplate, `The template "${String(templateId)}" is not declared by the host`, {
      reasonType: 'UnknownTemplate',
    });
  }
  const template = validateArgvTemplate(templates[templateId], `template "${templateId}"`);
  const allowedRoots = (request.allowedRoots ?? options.allowedRoots ?? []).map((root, index) =>
    resolveAllowedRoot(root, `allowedRoots[${index}]`),
  );
  const argv = buildArgumentVector(template, request.parameters ?? {}, { allowedRoots });
  const cwd = resolveWorkingDirectory(request.cwd);

  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();
  const envAllowList = options.envAllowList ?? DEFAULT_ENV_ALLOW_LIST;
  const extraEnvironment = { ...(options.env ?? {}), ...(request.env ?? {}) };
  const environment = buildEnvironment(options.baseEnv ?? process.env, envAllowList, extraEnvironment);

  const timeoutMs = request.timeoutMs ?? options.timeoutMs ?? 60000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 24 * 60 * 60 * 1000) {
    fail(WORKER_DIAGNOSTIC_CODES.invalidProcessRequest, 'timeoutMs must be a positive safe integer no larger than 24 hours');
  }
  const terminationGraceMs = request.terminationGraceMs ?? options.terminationGraceMs ?? 2000;
  const stdoutLimitBytes = request.stdoutLimitBytes ?? options.stdoutLimitBytes ?? 64 * 1024;
  const stderrLimitBytes = request.stderrLimitBytes ?? options.stderrLimitBytes ?? 64 * 1024;
  const logEntryLimit = request.logEntryLimit ?? options.logEntryLimit ?? DEFAULT_LOG_ENTRY_LIMIT;
  const sampleIntervalMs = request.sampleIntervalMs ?? options.sampleIntervalMs ?? 500;

  const abortSignal = request.signal ?? null;
  if (abortSignal !== null && typeof abortSignal.addEventListener !== 'function') {
    fail(WORKER_DIAGNOSTIC_CODES.invalidProcessRequest, 'signal must be an AbortSignal');
  }

  const startedAtMs = nowMilliseconds();
  const startedAt = clock().toISOString();
  const stdoutStream = new PassThrough({ highWaterMark: 1024 * 1024 });

  const log = [];
  let logSequence = 0;
  const capturedStdout = [];
  const capturedStderr = [];
  let capturedStdoutBytes = 0;
  let capturedStderrBytes = 0;
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let logTruncated = false;

  function recordEntry(channelType, text) {
    if (log.length >= logEntryLimit) {
      logTruncated = true;
      return;
    }
    logSequence += 1;
    const entry = { seq: logSequence, at: clock().toISOString(), channelType, text };
    log.push(entry);
  }

  let child;
  try {
    child = spawn(tool.executablePath, argv, {
      cwd,
      env: environment,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
  } catch (error) {
    stdoutStream.end();
    fail(WORKER_DIAGNOSTIC_CODES.spawnFailed, 'The bound executable could not be started', {
      reasonType: 'SpawnFailed',
      details: { errorCode: error && error.code ? String(error.code) : null },
    });
  }

  const samples = [];
  let sampleInFlight = false;
  let sampleTimer = null;
  let timeoutTimer = null;
  let graceTimer = null;
  let settled = false;
  let timedOut = false;
  let cancelled = false;
  let termination = null;
  let resolveCompletion;
  const completion = new Promise((resolveCompletionPromise) => {
    resolveCompletion = resolveCompletionPromise;
  });

  const pid = typeof child.pid === 'number' ? child.pid : null;

  function captureStdout(chunk) {
    const text = chunk.toString('utf8');
    stdoutBytes += chunk.length;
    if (capturedStdoutBytes < stdoutLimitBytes) {
      const remaining = stdoutLimitBytes - capturedStdoutBytes;
      const slice = text.length > remaining ? text.slice(0, remaining) : text;
      capturedStdout.push(slice);
      capturedStdoutBytes += Buffer.byteLength(slice, 'utf8');
      if (slice.length < text.length) stdoutTruncated = true;
    } else {
      stdoutTruncated = true;
    }
    recordEntry('Stdout', text.length > 4096 ? `${text.slice(0, 4096)}...` : text);
    if (typeof request.onStdout === 'function') {
      try {
        request.onStdout(chunk);
      } catch {
        // A consumer must never break the capture loop.
      }
    }
  }

  function captureStderr(chunk) {
    const text = chunk.toString('utf8');
    stderrBytes += chunk.length;
    if (capturedStderrBytes < stderrLimitBytes) {
      const remaining = stderrLimitBytes - capturedStderrBytes;
      const slice = text.length > remaining ? text.slice(0, remaining) : text;
      capturedStderr.push(slice);
      capturedStderrBytes += Buffer.byteLength(slice, 'utf8');
      if (slice.length < text.length) stderrTruncated = true;
    } else {
      stderrTruncated = true;
    }
    recordEntry('Stderr', text.length > 4096 ? `${text.slice(0, 4096)}...` : text);
    if (typeof request.onStderr === 'function') {
      try {
        request.onStderr(chunk);
      } catch {
        // A consumer must never break the capture loop.
      }
    }
  }

  child.stdout.on('data', (chunk) => {
    captureStdout(chunk);
    if (stdoutStream.destroyed || stdoutStream.writableEnded) return;
    if (!stdoutStream.write(chunk)) {
      child.stdout.pause();
      stdoutStream.once('drain', () => child.stdout.resume());
    }
  });
  // A consumer may close the protocol stream while the child is still writing
  // (protocol isolation does exactly that). The write then fails, and an
  // unhandled stream error must never take the host down.
  stdoutStream.on('error', () => {});
  child.stderr.on('data', (chunk) => captureStderr(chunk));
  child.stdin.on('error', () => {
    // A plugin that exits before reading stdin is a normal terminal outcome.
  });

  async function takeSample() {
    if (pid === null || sampleInFlight || settled) return;
    sampleInFlight = true;
    try {
      const sample = await sampleProcess(pid, { clock });
      if (sample !== null && !settled) samples.push(sample);
    } finally {
      sampleInFlight = false;
    }
  }

  if (sampleIntervalMs > 0) {
    sampleTimer = setInterval(() => {
      void takeSample();
    }, sampleIntervalMs);
    if (typeof sampleTimer.unref === 'function') sampleTimer.unref();
    void takeSample();
  }

  function clearTimers() {
    if (timeoutTimer !== null) clearTimeout(timeoutTimer);
    if (graceTimer !== null) clearTimeout(graceTimer);
    if (sampleTimer !== null) clearInterval(sampleTimer);
    timeoutTimer = null;
    graceTimer = null;
    sampleTimer = null;
  }

  function settle(statusType, details) {
    if (settled) return;
    settled = true;
    clearTimers();
    const durationMs = Math.max(0, nowMilliseconds() - startedAtMs);
    const resourceSummary = {
      durationMs,
      stdoutBytes,
      stderrBytes,
      ...summarizeSamples(samples),
    };
    stdoutStream.end();
    resolveCompletion({
      statusType,
      pid,
      startedAt,
      finishedAt: clock().toISOString(),
      durationMs,
      exitCode: details.exitCode ?? null,
      signalType: details.signalType ?? null,
      timedOut,
      cancelled,
      terminationType: termination === null ? 'Natural' : 'Terminated',
      termination,
      spawnType: 'Direct',
      shellUsed: false,
      executableLogicalId: tool.logicalId,
      executableDigest: tool.executableDigest ?? null,
      bindingDriftStatusType: bindingCheck.driftStatusType,
      bindingCheckedAt: bindingCheck.checkedAt,
      stdoutBytes,
      stderrBytes,
      capturedStdout: capturedStdout.join(''),
      capturedStderr: capturedStderr.join(''),
      stdoutTruncated,
      stderrTruncated,
      log,
      logTruncated,
      resourceSummary,
      samples,
      errorCode: details.errorCode ?? null,
    });
  }

  function terminateOwnProcessTree(reasonType) {
    if (settled || pid === null || termination !== null) return;
    if (process.platform === 'win32') {
      const taskkill = resolveTaskkillPath();
      termination = {
        reasonType,
        targetPid: pid,
        scopeType: 'OwnProcessTree',
        methodType: 'Taskkill',
      };
      try {
        const killer = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.on('error', () => {});
        if (typeof killer.unref === 'function') killer.unref();
      } catch {
        // The direct child kill below is still attempted.
      }
    } else {
      termination = {
        reasonType,
        targetPid: pid,
        scopeType: 'OwnProcessTree',
        methodType: 'ProcessGroup',
      };
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // Fall through to the direct child.
      }
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
    graceTimer = setTimeout(() => {
      settle('Exited', { exitCode: null, signalType: null, errorCode: null });
    }, terminationGraceMs);
    if (typeof graceTimer.unref === 'function') graceTimer.unref();
  }

  function requestCancellation(reasonType) {
    if (settled) return;
    cancelled = true;
    terminateOwnProcessTree(reasonType);
  }

  child.on('error', (error) => {
    settle('SpawnFailed', { exitCode: null, signalType: null, errorCode: error && error.code ? String(error.code) : null });
  });
  child.on('close', (exitCode, signalType) => {
    if (timedOut) terminateOwnProcessTree('Timeout');
    settle('Exited', { exitCode: exitCode ?? null, signalType: signalType ?? null, errorCode: null });
  });

  timeoutTimer = setTimeout(() => {
    timedOut = true;
    terminateOwnProcessTree('Timeout');
  }, timeoutMs);
  if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();

  let abortListener = null;
  if (abortSignal !== null) {
    if (abortSignal.aborted) {
      requestCancellation('Aborted');
    } else {
      abortListener = () => requestCancellation('Aborted');
      abortSignal.addEventListener('abort', abortListener, { once: true });
    }
  }

  if (request.stdinPayload !== undefined) {
    const payload = request.stdinPayload;
    try {
      if (typeof payload === 'string') child.stdin.write(payload, 'utf8');
      else if (payload instanceof Uint8Array) child.stdin.write(payload);
      else fail(WORKER_DIAGNOSTIC_CODES.invalidProcessRequest, 'stdinPayload must be a string or bytes');
    } catch {
      // The child may have exited already; the close handler settles the receipt.
    }
  }
  if (request.closeStdin === true) {
    try {
      child.stdin.end();
    } catch {
      // Already ended.
    }
  }

  return {
    pid,
    startedAt,
    stdin: child.stdin,
    stdoutStream,
    child,
    completion,
    get settled() {
      return settled;
    },
    get timedOut() {
      return timedOut;
    },
    get cancelled() {
      return cancelled;
    },
    cancel(reasonType = 'Cancelled') {
      cancelled = true;
      terminateOwnProcessTree(reasonType);
    },
    terminate(reasonType = 'Terminated') {
      terminateOwnProcessTree(reasonType);
    },
    takeSample,
    recordProtocolEvent(eventType, details = {}) {
      recordEntry('Protocol', JSON.stringify({ eventType, ...details }));
    },
    logSnapshot() {
      return { log: [...log], truncated: logTruncated };
    },
    detachAbortListener() {
      if (abortListener !== null && abortSignal !== null && typeof abortSignal.removeEventListener === 'function') {
        abortSignal.removeEventListener('abort', abortListener);
        abortListener = null;
      }
    },
  };
}

/** Start a managed process and wait for its receipt. */
export async function runManagedProcess(request, options = {}) {
  const handle = startManagedProcess(request, options);
  try {
    return await handle.completion;
  } finally {
    handle.detachAbortListener();
  }
}

export { DEFAULT_ENV_ALLOW_LIST };
