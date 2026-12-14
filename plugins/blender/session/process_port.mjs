// The process port between this plugin and a Blender executable.
//
// Three separate responsibilities live here, all of them without a dependency on
// the host control plane:
//
//   detectBlenderBinary   find a Blender executable from the environment, the way
//                         a project host would before it issues a private binding;
//   buildBlenderCommand   assemble the argument vector. The vector is a plain
//                         array of strings, `shell` is literally false, and the
//                         three isolation flags are injected here exactly once, so
//                         no recipe and no caller can drop or reorder them;
//   createNodeProcessRunner
//                         the fallback executor: spawn(executable, argv, { shell:
//                         false }), byte capped capture, timeout that kills the
//                         process it started.
//
// A project host should inject a stronger runner (C09's managed process runner
// re-hashes a private binding before every launch and refuses a raw command
// line). This module therefore defines a *port*, not a policy: `executeBlenderBuild`
// only ever calls `runner(request)` with an absolute executable, an absolute
// script and an argument array. It never builds a command line string.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join } from 'node:path';

export const REQUIRED_FLAGS = Object.freeze(['--background', '--factory-startup', '--disable-autoexec']);
export const PYTHON_EXIT_CODE = '3';
export const ROLE_TYPES = Object.freeze(['Build', 'Readback']);
export const BLENDER_LOGICAL_ID = 'blender';

const EXECUTABLE_NAMES = Object.freeze({
  win32: Object.freeze(['blender.exe']),
  darwin: Object.freeze(['Blender', 'blender']),
  linux: Object.freeze(['blender']),
});

export class ProcessPortError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = 'ProcessPortError';
    this.code = code;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function fail(code, message) {
  throw new ProcessPortError(code, message);
}

export function sha256File(path) {
  return new Promise((resolvePromise, rejectPromise) => {
    const digest = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('error', rejectPromise);
    stream.on('data', (chunk) => digest.update(chunk));
    stream.on('end', () => resolvePromise(`sha256:${digest.digest('hex')}`));
  });
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Binary discovery
// ---------------------------------------------------------------------------------------------

function candidateInDirectory(directory, platform) {
  const names = EXECUTABLE_NAMES[platform] ?? EXECUTABLE_NAMES.linux;
  for (const name of names) {
    const direct = join(directory, name);
    if (isFile(direct)) return direct;
  }
  // A versioned install directory (`blender-<version>-<platform>`) or a macOS
  // bundle is a common shape. Scan one level, sorted, so the answer is stable.
  let children;
  try {
    children = readdirSync(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  const sorted = [...children].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  for (const child of sorted) {
    if (!child.isDirectory()) continue;
    const nested = join(directory, child.name);
    for (const name of names) {
      const candidate = join(nested, name);
      if (isFile(candidate)) return candidate;
    }
    const bundle = join(nested, 'Contents', 'MacOS', 'Blender');
    if (isFile(bundle)) return bundle;
  }
  return null;
}

function splitSearchPath(value, platform) {
  if (typeof value !== 'string' || value.length === 0) return [];
  return value
    .split(platform === 'win32' ? delimiter : ':')
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter((entry) => entry.length > 0);
}

/**
 * Find a Blender executable.
 *
 * The order is explicit so a host can recreate it:
 *   1. `options.binaryPath`             an operator supplied absolute executable;
 *   2. `MAHO_BLENDER_BIN`               an absolute executable;
 *   3. `MAHO_BLENDER_DIR`               an installation directory;
 *   4. `MAHO_PROBE_EXTRA_PATHS`         the discovery layer's extra search path;
 *   5. `PATH`                           the platform search path.
 *
 * Nothing is written, nothing is executed, and a missing tool returns `ToolMissing`
 * with an explanation instead of an empty string: a caller must be able to tell
 * "not installed" from "installed but not run".
 */
export function detectBlenderBinary(options = {}) {
  const pinned = options.binaryPath !== undefined && options.binaryPath !== null;
  // A supplied binding pins one executable. Discovery must never substitute another.
  const environment = pinned ? {} : (options.environment ?? process.env);
  const platform = options.platform ?? process.platform;
  const searchedSourceTypes = [];
  const diagnostics = [];

  const attempt = (sourceType, locate) => {
    searchedSourceTypes.push(sourceType);
    try {
      const found = locate();
      return found === null || found === undefined ? null : { sourceType, binaryPath: found };
    } catch {
      return null;
    }
  };

  const ordered = [];
  if (pinned) {
    ordered.push(
      attempt('ExplicitPath', () => (isAbsolute(options.binaryPath) && isFile(options.binaryPath) ? options.binaryPath : null)),
    );
  }
  const binaryEnvironment = environment.MAHO_BLENDER_BIN;
  if (typeof binaryEnvironment === 'string' && binaryEnvironment.trim().length > 0) {
    ordered.push(
      attempt('BinaryEnvironment', () => (isAbsolute(binaryEnvironment.trim()) && isFile(binaryEnvironment.trim()) ? binaryEnvironment.trim() : null)),
    );
  }
  const directoryEnvironment = environment.MAHO_BLENDER_DIR;
  if (typeof directoryEnvironment === 'string' && directoryEnvironment.trim().length > 0) {
    ordered.push(
      attempt('DirectoryEnvironment', () => {
        const directory = directoryEnvironment.trim();
        return isDirectory(directory) ? candidateInDirectory(directory, platform) : null;
      }),
    );
  }
  const extraSearch = pinned ? '' : (environment.MAHO_PROBE_EXTRA_PATHS ?? options.extraSearchPaths ?? '');
  const extraDirectories = splitSearchPath(extraSearch, platform);
  if (extraDirectories.length > 0) {
    ordered.push(
      attempt('ProbeSearchPath', () => {
        for (const directory of extraDirectories) {
          const found = candidateInDirectory(directory, platform);
          if (found !== null) return found;
        }
        return null;
      }),
    );
  }
  const pathValue = environment.PATH ?? environment.Path ?? '';
  if (typeof pathValue === 'string' && pathValue.length > 0) {
    ordered.push(
      attempt('PathEnvironment', () => {
        for (const directory of splitSearchPath(pathValue, platform)) {
          const found = candidateInDirectory(directory, platform);
          if (found !== null) return found;
        }
        return null;
      }),
    );
  }

  const hit = ordered.find((entry) => entry !== null) ?? null;
  if (hit === null) {
    const message = pinned ? 'The explicitly bound Blender executable is missing or invalid' :
      'No Blender executable was found through MAHO_BLENDER_BIN, MAHO_BLENDER_DIR, MAHO_PROBE_EXTRA_PATHS or PATH; ' +
      'a native Blender project cannot be built or read back on this machine';
    diagnostics.push({ code: 'ToolMissing', severityType: 'Error', message });
    return {
      statusType: 'Missing',
      code: 'ToolMissing',
      logicalId: BLENDER_LOGICAL_ID,
      binaryPath: null,
      binaryName: null,
      sourceType: null,
      searchedSourceTypes,
      diagnostics,
    };
  }
  return {
    statusType: 'Found',
    code: 'ToolFound',
    logicalId: BLENDER_LOGICAL_ID,
    binaryPath: hit.binaryPath,
    binaryName: basename(hit.binaryPath),
    sourceType: hit.sourceType,
    searchedSourceTypes,
    diagnostics,
  };
}

// ---------------------------------------------------------------------------------------------
// Command construction
// ---------------------------------------------------------------------------------------------

/**
 * Build the argument vector of one Blender invocation.
 *
 * The three isolation flags are inserted by this function, from a frozen constant,
 * and never accepted from a caller. `--python-exit-code` is added so a Python
 * exception becomes a non zero process exit instead of a silent success.
 *
 * The result is `{ executablePath, argv, shell: false, roleType }`: an array, not a
 * command line, so a path with spaces or a non-ASCII segment needs no quoting and
 * no shell is ever involved.
 */
export function buildBlenderCommand(options = {}) {
  const roleType = options.roleType;
  if (!ROLE_TYPES.includes(roleType)) fail('CommandRole', `roleType must be one of ${ROLE_TYPES.join(', ')}`);
  const executablePath = options.blenderPath ?? options.executablePath;
  if (typeof executablePath !== 'string' || !isAbsolute(executablePath)) {
    fail('CommandExecutable', 'the Blender executable must be an absolute path');
  }
  const scriptPath = options.scriptPath;
  if (typeof scriptPath !== 'string' || !isAbsolute(scriptPath)) fail('CommandScript', 'the Blender Python script must be an absolute path');
  if (!scriptPath.toLowerCase().endsWith('.py')) fail('CommandScript', 'the Blender Python script must end with .py');
  const argv = [...REQUIRED_FLAGS, '--python-exit-code', PYTHON_EXIT_CODE];
  if (roleType === 'Readback') {
    const blendPath = options.blendPath;
    if (typeof blendPath !== 'string' || !isAbsolute(blendPath)) fail('CommandProject', 'a readback needs the absolute project path');
    if (!blendPath.toLowerCase().endsWith('.blend')) fail('CommandProject', 'a readback project must end with .blend');
    argv.push(blendPath);
  }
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

/** The exact argument prefix every Blender invocation must carry. */
export function requiredArgumentPrefix() {
  return [...REQUIRED_FLAGS, '--python-exit-code', PYTHON_EXIT_CODE];
}

// ---------------------------------------------------------------------------------------------
// Fallback runner
// ---------------------------------------------------------------------------------------------

const DEFAULT_CAPTURE_LIMIT_BYTES = 8 * 1024 * 1024;

function killProcessTree(child, signal) {
  if (child === null || typeof child.pid !== 'number') return;
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? process.env.windir ?? '';
    const taskkill = isAbsolute(systemRoot) ? join(systemRoot, 'System32', 'taskkill.exe') : 'taskkill';
    try {
      const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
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
 * Create the default runner of the process port.
 *
 * `request` is `{ roleType, executablePath, argv, cwd, environment, timeoutMs,
 * signal }`. The runner answers `{ exitCode, signalType, stdout, stderr,
 * durationMs, timedOut, cancelled, captureTruncated, spawnErrorCode }`.
 *
 * A host that already has a managed process layer (private binding, argument
 * template, receipt) injects that instead; the shape above is the whole contract.
 */
export function createNodeProcessRunner(options = {}) {
  const captureLimitBytes = options.captureLimitBytes ?? DEFAULT_CAPTURE_LIMIT_BYTES;

  return function runWithNode(request) {
    if (!isPlainObject(request)) fail('RunnerRequest', 'the runner expects a request object');
    if (request.shell !== undefined && request.shell !== false) fail('RunnerShell', 'the runner never starts a shell');
    const executablePath = request.executablePath;
    if (typeof executablePath !== 'string' || !isAbsolute(executablePath)) fail('RunnerExecutable', 'the executable must be an absolute path');
    if (!Array.isArray(request.argv) || request.argv.some((entry) => typeof entry !== 'string')) {
      fail('RunnerArguments', 'the argument vector must be an array of strings');
    }
    const timeoutMs = request.timeoutMs ?? options.timeoutMs ?? 600000;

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
      let stdoutBytes = 0;
      const stderr = [];
      let stderrBytes = 0;
      let captureTruncated = false;
      let settled = false;
      let timedOut = false;
      let cancelled = false;
      let timer = null;
      let abortListener = null;

      const append = (bucket, chunk) => {
        const size = chunk.length;
        if (bucket === stdout) {
          stdoutBytes += size;
          if (stdoutBytes <= captureLimitBytes) stdout.push(chunk);
          else captureTruncated = true;
        } else {
          stderrBytes += size;
          if (stderrBytes <= captureLimitBytes) stderr.push(chunk);
          else captureTruncated = true;
        }
      };

      child.stdout?.on('data', (chunk) => append(stdout, chunk));
      child.stderr?.on('data', (chunk) => append(stderr, chunk));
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
        if (request.signal && typeof request.signal.removeEventListener === 'function' && abortListener !== null) {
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

/**
 * Normalise whatever a runner returned into the receipt this plugin relies on.
 *
 * A host runner carries its own receipt (C09 returns exit status, byte counts,
 * resource samples and a binding drift record). Only these fields are required, so
 * the rest of the receipt passes through untouched under `receipt`.
 */
export function normalizeProcessResult(result, options = {}) {
  if (!isPlainObject(result)) fail('RunnerResult', 'the runner must answer a result object');
  const exitCode = result.exitCode === undefined ? null : result.exitCode;
  if (exitCode !== null && !Number.isSafeInteger(exitCode)) fail('RunnerResult', 'exitCode must be an integer or null');
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';
  return {
    roleType: options.roleType ?? null,
    exitCode,
    signalType: result.signalType === undefined ? null : result.signalType,
    stdout,
    stderr,
    durationMs: Number.isSafeInteger(result.durationMs) ? result.durationMs : null,
    timedOut: result.timedOut === true,
    cancelled: result.cancelled === true,
    captureTruncated: result.captureTruncated === true || result.stdoutTruncated === true || result.stderrTruncated === true,
    spawnErrorCode: result.spawnErrorCode === undefined ? null : result.spawnErrorCode,
    receipt: result.receipt ?? null,
  };
}

/** Read the last complete marker line a Blender script printed. */
export function findMarker(stdout, marker) {
  const prefix = `${marker} `;
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith(prefix)) {
      const payload = trimmed.slice(prefix.length);
      try {
        return JSON.parse(payload);
      } catch {
        return { unparsable: payload };
      }
    }
  }
  return null;
}
