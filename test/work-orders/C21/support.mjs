// C21 — the real-tool half of the suite: find Blender, run one export, read the report.
//
// The executable is discovered from the environment at run time:
//
//   MAHO_BLENDER_BIN   an absolute Blender executable
//   MAHO_BLENDER_DIR   an installation directory
//
// Neither value is ever written into a delivered file: only the *source type* that
// produced the answer is reported, so a run on another machine says `ToolMissing`
// instead of pretending the tool was there.
//
// When no Blender is reachable the suite still asserts one honest case — discovery
// answers `ToolMissing`, the export step answers `Unavailable`, and no container is
// fabricated. That is an assertion, not a skip.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';

export const EXPORT_MARKER = 'C21_BLENDER_EXPORT';

/** The isolation flags every Blender invocation in this suite carries. */
export const ISOLATION_PREFIX = Object.freeze([
  '--background',
  '--factory-startup',
  '--disable-autoexec',
  '--python-exit-code',
  '3',
]);

function existsFile(path) {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Locate a Blender executable from the environment.
 *
 * The answer always names which source produced it, because "no Blender" and "a
 * Blender I decided not to use" must not look the same in a report.
 */
export function detectBlender(environment = process.env) {
  const searchedSourceTypes = [];
  const candidates = [];
  const binaryPath = environment.MAHO_BLENDER_BIN;
  if (typeof binaryPath === 'string' && binaryPath.length > 0) {
    searchedSourceTypes.push('ExplicitBinary');
    candidates.push({ sourceType: 'ExplicitBinary', path: binaryPath });
  }
  const directory = environment.MAHO_BLENDER_DIR;
  if (typeof directory === 'string' && directory.length > 0) {
    searchedSourceTypes.push('InstallDirectory');
    candidates.push({ sourceType: 'InstallDirectory', path: join(directory, 'blender.exe') });
    candidates.push({ sourceType: 'InstallDirectory', path: join(directory, 'blender') });
  }
  for (const candidate of candidates) {
    if (!isAbsolute(candidate.path)) continue;
    if (!existsFile(candidate.path)) continue;
    return {
      statusType: 'Found',
      codeType: null,
      binaryPath: candidate.path,
      sourceType: candidate.sourceType,
      searchedSourceTypes,
      diagnostics: [],
    };
  }
  return {
    statusType: 'Missing',
    codeType: 'ToolMissing',
    binaryPath: null,
    sourceType: null,
    searchedSourceTypes,
    diagnostics: [
      {
        codeType: 'ToolMissing',
        severityType: 'Error',
        message:
          'no Blender executable was found in MAHO_BLENDER_BIN or MAHO_BLENDER_DIR; ' +
          'the real export case reports the missing tool instead of fabricating a container',
        detail: { searchedSourceTypeCount: searchedSourceTypes.length },
      },
    ],
  };
}

function runProcess(executablePath, argv, options = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(executablePath, argv, {
      cwd: options.cwd ?? undefined,
      env: options.environment ?? process.env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // The process was already gone.
      }
      resolve({
        exitCode: null,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        timedOut: true,
        spawnErrorCode: null,
      });
    }, options.timeoutMs ?? 300000);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: null,
        stdout,
        stderr: `${stderr}${String(error && error.message)}`,
        durationMs: Date.now() - startedAt,
        timedOut: false,
        spawnErrorCode: error && error.code ? String(error.code) : 'SpawnFailed',
      });
    });
    child.on('close', (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: exitCode ?? null,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        timedOut: false,
        spawnErrorCode: null,
      });
    });
  });
}

/**
 * Export the fixture scene with a real Blender.
 *
 * The argv is an array, `shell` is never used, and the isolation flags are inserted
 * from a frozen constant: a directory whose path holds a space or a non-ASCII segment
 * needs no quoting and cannot be reinterpreted by a shell.
 */
export async function exportSceneWithBlender(options = {}) {
  if (typeof options.binaryPath !== 'string' || !isAbsolute(options.binaryPath)) {
    return {
      statusType: 'Unavailable',
      codeType: 'ToolMissing',
      glbPath: null,
      reportPath: null,
      report: null,
      processResult: null,
      command: null,
      diagnostics: [
        { codeType: 'ToolMissing', severityType: 'Error', message: 'exportSceneWithBlender needs an absolute Blender executable' },
      ],
    };
  }
  if (typeof options.scriptPath !== 'string' || !isAbsolute(options.scriptPath)) {
    return {
      statusType: 'Unavailable',
      codeType: 'ScriptMissing',
      glbPath: null,
      reportPath: null,
      report: null,
      processResult: null,
      command: null,
      diagnostics: [
        { codeType: 'ScriptMissing', severityType: 'Error', message: 'exportSceneWithBlender needs the export script path' },
      ],
    };
  }
  const glbPath = join(options.outputDirectory ?? tmpdir(), 'exported-stage.glb');
  const reportPath = join(options.outputDirectory ?? tmpdir(), 'exported-stage-report.json');
  const argv = [...ISOLATION_PREFIX, '--python', options.scriptPath, '--', glbPath, reportPath];
  const command = { roleType: 'Export', shell: false, argumentCount: argv.length, isolationFlagCount: ISOLATION_PREFIX.length };
  const processResult = await runProcess(options.binaryPath, argv, {
    timeoutMs: options.timeoutMs ?? 300000,
    cwd: options.outputDirectory,
  });
  let report = null;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch {
    report = null;
  }
  const produced = processResult.exitCode === 0 && existsFile(glbPath) && report !== null;
  return {
    statusType: produced ? 'Exported' : 'Failed',
    codeType: produced ? null : processResult.timedOut ? 'ExportTimedOut' : 'ExportFailed',
    glbPath: existsFile(glbPath) ? glbPath : null,
    reportPath,
    report,
    processResult,
    command,
    diagnostics: produced
      ? []
      : [
          {
            codeType: 'ExportFailed',
            severityType: 'Error',
            message: `the Blender export process exited ${processResult.exitCode}`,
            detail: { stderrTail: processResult.stderr.slice(-2000) },
          },
        ],
  };
}

/** The marker line a Blender export prints, if any. */
export function findExportMarker(stdout) {
  const prefix = `${EXPORT_MARKER} `;
  let found = null;
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(prefix)) continue;
    try {
      found = JSON.parse(trimmed.slice(prefix.length));
    } catch {
      found = null;
    }
  }
  return found;
}
