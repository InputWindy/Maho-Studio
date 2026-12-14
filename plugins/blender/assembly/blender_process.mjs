// The process port between the assembly layer and a Blender executable.
//
// Two Blender invocations belong to this layer, and both are ordinary, isolated
// background processes:
//
//   Assemble  `assemble_scene.py`  verifies every part digest and unit, imports the
//                                  parts into `Assembly/<partId>`, applies the declared
//                                  transform to the part container, writes the identity
//                                  properties and saves a *new* isolated project;
//   Identity  `read_identity.py`   opens the saved project read only and reports the
//                                  stable identity every object and material carries.
//
// The isolation flags are not restated here: they are taken from C11's frozen
// `requiredArgumentPrefix()`, so a caller cannot reorder, drop or double them, and one
// definition covers both plugins. The argument vector stays an array of strings —
// never a command line — so a path with a space or a non-ASCII segment needs no
// quoting and no shell is ever involved.
//
// The three isolation points C11 established still hold: `--background`,
// `--factory-startup` and `--disable-autoexec`, with `--python-exit-code 3` so a
// Python exception becomes a non zero exit instead of a silent success. Both scripts
// additionally assert that automatic Python execution is disabled before they open
// anything.

import { isAbsolute } from 'node:path';

import {
  detectBlenderBinary,
  findMarker,
  normalizeProcessResult,
  requiredArgumentPrefix,
} from '../session/index.mjs';

export const ASSEMBLY_PROJECT_ROLES = Object.freeze(['Assemble', 'Identity']);

export const ASSEMBLE_FAILURE_MARKER = 'MAHO_ASSEMBLE_FAILURE';
export const IDENTITY_FAILURE_MARKER = 'MAHO_IDENTITY_FAILURE';

export const ASSEMBLY_SCRIPT_NAMES = Object.freeze({
  Assemble: 'assemble_scene.py',
  Identity: 'read_identity.py',
});

export const DEFAULT_ASSEMBLE_TIMEOUT_MS = 900000;
export const DEFAULT_IDENTITY_TIMEOUT_MS = 600000;

export class AssemblyProcessError extends TypeError {
  constructor(code, message) {
    super(message);
    this.name = 'AssemblyProcessError';
    this.code = code;
  }
}

/**
 * Build the argument vector of one assembly layer Blender invocation.
 *
 * The result is `{ roleType, executablePath, argv, shell: false, workingDirectory }`:
 * an array, not a command line.
 */
export function buildAssemblyCommand(options = {}) {
  const roleType = options.roleType;
  if (!ASSEMBLY_PROJECT_ROLES.includes(roleType)) {
    throw new AssemblyProcessError('CommandRole', `roleType must be one of ${ASSEMBLY_PROJECT_ROLES.join(', ')}`);
  }
  const executablePath = options.blenderPath ?? options.executablePath;
  if (typeof executablePath !== 'string' || !isAbsolute(executablePath)) {
    throw new AssemblyProcessError('CommandExecutable', 'the Blender executable must be an absolute path');
  }
  const scriptPath = options.scriptPath;
  if (typeof scriptPath !== 'string' || !isAbsolute(scriptPath)) {
    throw new AssemblyProcessError('CommandScript', 'the Blender Python script must be an absolute path');
  }
  if (!scriptPath.toLowerCase().endsWith('.py')) {
    throw new AssemblyProcessError('CommandScript', 'the Blender Python script must end with .py');
  }
  const argv = [...requiredArgumentPrefix(), '--python', scriptPath, '--'];
  const scriptArguments = options.arguments ?? [];
  if (!Array.isArray(scriptArguments)) throw new AssemblyProcessError('CommandArguments', 'arguments must be an array of strings');
  for (const [index, entry] of scriptArguments.entries()) {
    if (typeof entry !== 'string' || entry.length === 0) {
      throw new AssemblyProcessError('CommandArguments', `arguments[${index}] must be a non-empty string`);
    }
    if (entry.includes('\u0000')) throw new AssemblyProcessError('CommandArguments', `arguments[${index}] contains a NUL character`);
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

/**
 * Run one assembly layer Blender invocation through the injected process port.
 *
 * The port answers the same receipt C11 relies on: `{ exitCode, signalType, stdout,
 * stderr, durationMs, timedOut, cancelled }`. A runner that throws or answers an
 * unusable receipt is reported as a failed invocation, never as a success.
 */
export async function invokeAssemblyProcess(runner, command, options = {}) {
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
  let raw;
  try {
    raw = await runner(request);
  } catch (error) {
    return {
      ok: false,
      request,
      result: normalizeProcessResult({
        exitCode: null,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        spawnErrorCode: 'RunnerThrew',
      }),
    };
  }
  try {
    return { ok: true, request, result: normalizeProcessResult(raw, { roleType: command.roleType }) };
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

/**
 * Discover the Blender executable the same way C11 does.
 *
 * The discovery order, the `ExplicitPath` first attempt and the `ToolMissing` diagnostic
 * all come from the session plugin: one definition, so a host recreating the order from
 * this layer's documentation recreates the same one.
 */
export function detectAssemblyBlender(options = {}) {
  return detectBlenderBinary({ environment: options.environment, binaryPath: options.blenderPath });
}

/** Read the failure marker line a script printed, if any. */
export function failureMarkerOf(roleType, stdout) {
  const marker = roleType === 'Identity' ? IDENTITY_FAILURE_MARKER : ASSEMBLE_FAILURE_MARKER;
  return findMarker(stdout, marker);
}
