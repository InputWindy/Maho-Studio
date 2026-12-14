// C17 — the process port used by the mandatory independent readback.
//
// A rebuild is only as trustworthy as the process that checks it, so the check
// runs somewhere else: the rebuilt GLB is handed to a *new* Node process, and —
// when a real Blender is available — to a *new* Blender process that imports the
// GLB, saves a packed `.blend` and reads every material slot back out of that
// file. Neither process shares memory with the rebuild, so neither can "agree"
// with it by accident.
//
// Two rules are enforced here rather than trusted to a caller:
//
//   * the isolation flags (`--background --factory-startup --disable-autoexec`)
//     are inserted from a frozen constant and never accepted as input, and
//     `--python-exit-code` turns a Python exception into a non-zero exit;
//   * the argument vector is an array, `shell` is literally false, and no code
//     path builds a command line string, so a path with a space or a non-ASCII
//     segment needs no quoting and no shell is ever involved.
//
// A host with a managed runner (receipts, private bindings, resource sampling)
// injects it: `rebuildMaterialBindings({ readback: { processRunner } })` only
// ever calls `runner(request)` with `{ roleType, executablePath, argv, cwd,
// environment, timeoutMs, signal }`.

import { spawn } from 'node:child_process';
import { isAbsolute, join } from 'node:path';

export const REQUIRED_ISOLATION_FLAGS = Object.freeze(['--background', '--factory-startup', '--disable-autoexec']);
export const PYTHON_EXIT_CODE = '3';
export const PROCESS_ROLE_TYPES = Object.freeze(['Package', 'Readback', 'NodeReadback']);

export class ProcessPortError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = 'ProcessPortError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new ProcessPortError(code, message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** The exact argument prefix every Blender invocation must carry. */
export function requiredArgumentPrefix() {
  return [...REQUIRED_ISOLATION_FLAGS, '--python-exit-code', PYTHON_EXIT_CODE];
}

/**
 * Assemble one Blender invocation.
 *
 * `arguments` are the script's own arguments, appended after the `--` separator
 * so Blender stops parsing them. The script decides whether it packages a GLB
 * into a `.blend` or reads one back; both roles get the same isolation flags.
 */
export function buildBlenderCommand(options = {}) {
  const roleType = options.roleType;
  if (!PROCESS_ROLE_TYPES.includes(roleType) || roleType === 'NodeReadback') {
    fail('CommandRole', `roleType must be Package or Readback, received ${JSON.stringify(roleType)}`);
  }
  const executablePath = options.executablePath;
  if (typeof executablePath !== 'string' || !isAbsolute(executablePath)) {
    fail('CommandExecutable', 'the Blender executable must be an absolute path');
  }
  const scriptPath = options.scriptPath;
  if (typeof scriptPath !== 'string' || !isAbsolute(scriptPath)) {
    fail('CommandScript', 'the Blender Python script must be an absolute path');
  }
  if (!scriptPath.toLowerCase().endsWith('.py')) fail('CommandScript', 'the Blender Python script must end with .py');
  const argv = requiredArgumentPrefix();
  argv.push('--python', scriptPath, '--');
  const scriptArguments = options.arguments ?? [];
  if (!Array.isArray(scriptArguments)) fail('CommandArguments', 'arguments must be an array of strings');
  for (const [index, entry] of scriptArguments.entries()) {
    if (typeof entry !== 'string' || entry.length === 0) fail('CommandArguments', `arguments[${index}] must be a non-empty string`);
    if (entry.includes('\u0000')) fail('CommandArguments', `arguments[${index}] contains a NUL character`);
  }
  argv.push(...scriptArguments);
  return Object.freeze({
    roleType,
    executablePath,
    argv: Object.freeze(argv),
    shell: false,
    workingDirectory: options.workingDirectory ?? null,
  });
}

/** Assemble the independent Node readback invocation. */
export function buildNodeReadbackCommand(options = {}) {
  const executablePath = options.executablePath;
  if (typeof executablePath !== 'string' || !isAbsolute(executablePath)) {
    fail('CommandExecutable', 'the Node executable must be an absolute path');
  }
  const scriptPath = options.scriptPath;
  if (typeof scriptPath !== 'string' || !isAbsolute(scriptPath)) {
    fail('CommandScript', 'the readback script must be an absolute path');
  }
  if (!scriptPath.toLowerCase().endsWith('.mjs')) fail('CommandScript', 'the readback script must end with .mjs');
  const jobPath = options.jobPath;
  if (typeof jobPath !== 'string' || !isAbsolute(jobPath)) fail('CommandJob', 'the readback job must be an absolute path');
  return Object.freeze({
    roleType: 'NodeReadback',
    executablePath,
    argv: Object.freeze([scriptPath, jobPath]),
    shell: false,
    workingDirectory: options.workingDirectory ?? null,
  });
}

const DEFAULT_CAPTURE_LIMIT_BYTES = 4 * 1024 * 1024;

function killProcessTree(child, signal) {
  if (child === null || typeof child.pid !== 'number') return;
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? process.env.windir ?? '';
    const taskkill = isAbsolute(systemRoot) ? join(systemRoot, 'System32', 'taskkill.exe') : 'taskkill';
    try {
      const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => {});
      if (typeof killer.unref === 'function') killer.unref();
    } catch {
      // The direct kill below is still attempted.
    }
  } else {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // Fall through to the direct child.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already gone.
  }
}

/**
 * The fallback runner: `spawn(executable, argv, { shell: false })`, byte-capped
 * capture, a timeout that kills the process tree it started, and cancellation
 * through an `AbortSignal`.
 */
export function createNodeProcessRunner(options = {}) {
  const captureLimitBytes = options.captureLimitBytes ?? DEFAULT_CAPTURE_LIMIT_BYTES;
  const defaultTimeoutMs = options.timeoutMs ?? 300000;

  return function runWithNode(request) {
    if (!isPlainObject(request)) fail('RunnerRequest', 'the runner expects a request object');
    if (request.shell !== undefined && request.shell !== false) fail('RunnerShell', 'the runner never starts a shell');
    const executablePath = request.executablePath;
    if (typeof executablePath !== 'string' || !isAbsolute(executablePath)) fail('RunnerExecutable', 'the executable must be an absolute path');
    if (!Array.isArray(request.argv) || request.argv.some((entry) => typeof entry !== 'string')) {
      fail('RunnerArguments', 'the argument vector must be an array of strings');
    }
    const timeoutMs = request.timeoutMs ?? defaultTimeoutMs;

    return new Promise((settle) => {
      const startedAt = Date.now();
      let child;
      try {
        child = spawn(executablePath, request.argv, {
          cwd: request.cwd ?? undefined,
          env: request.environment ?? process.env,
          shell: false,
          windowsHide: true,
          detached: process.platform !== 'win32',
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
          cancelled: false,
          captureTruncated: false,
          spawnErrorCode: error && error.code ? String(error.code) : 'SpawnFailed',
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
      let cancelled = false;
      let timer = null;
      let abortListener = null;

      const append = (bucket, chunk, alreadyCaptured) => {
        if (alreadyCaptured + chunk.length <= captureLimitBytes) bucket.push(chunk);
        else captureTruncated = true;
      };
      child.stdout?.on('data', (chunk) => {
        append(stdout, chunk, stdoutBytes);
        stdoutBytes += chunk.length;
      });
      child.stderr?.on('data', (chunk) => {
        append(stderr, chunk, stderrBytes);
        stderrBytes += chunk.length;
      });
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
          cancelled,
          captureTruncated,
          spawnErrorCode: error && error.code ? String(error.code) : 'SpawnFailed',
        });
      });
      const finish = (exitCode, signalType) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (abortListener !== null && request.signal && typeof request.signal.removeEventListener === 'function') {
          request.signal.removeEventListener('abort', abortListener);
        }
        settle({
          exitCode,
          signalType,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
          durationMs: Date.now() - startedAt,
          timedOut,
          cancelled,
          captureTruncated,
          spawnErrorCode: null,
        });
      };
      child.on('close', (exitCode, signalType) => finish(exitCode ?? null, signalType ?? null));

      timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child, 'SIGKILL');
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      if (request.signal && typeof request.signal.addEventListener === 'function') {
        abortListener = () => {
          cancelled = true;
          killProcessTree(child, 'SIGKILL');
        };
        if (request.signal.aborted) abortListener();
        else request.signal.addEventListener('abort', abortListener, { once: true });
      }
    });
  };
}

/** Reduce whatever a runner returned to the fields this module relies on. */
export function normalizeProcessResult(result, options = {}) {
  if (!isPlainObject(result)) fail('RunnerResult', 'the runner must answer a result object');
  const exitCode = result.exitCode === undefined ? null : result.exitCode;
  if (exitCode !== null && !Number.isSafeInteger(exitCode)) fail('RunnerResult', 'exitCode must be an integer or null');
  return {
    roleType: options.roleType ?? result.roleType ?? null,
    exitCode,
    signalType: result.signalType === undefined ? null : result.signalType,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    durationMs: Number.isSafeInteger(result.durationMs) ? result.durationMs : null,
    timedOut: result.timedOut === true,
    cancelled: result.cancelled === true,
    captureTruncated: result.captureTruncated === true,
    spawnErrorCode: result.spawnErrorCode === undefined ? null : result.spawnErrorCode,
  };
}

/** Read the last complete marker line a child process printed. */
export function findMarker(stdout, marker) {
  const prefix = `${marker} `;
  let found = null;
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(prefix)) continue;
    const payload = trimmed.slice(prefix.length);
    try {
      found = JSON.parse(payload);
    } catch {
      found = { unparsable: payload };
    }
  }
  return found;
}
