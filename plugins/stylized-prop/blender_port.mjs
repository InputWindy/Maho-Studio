// Isolated Blender process port for the stylized-prop plugin.
// Strictly uses Node built-ins + public SDK; never imports other plugins or host internals.

import { validatePropRecipe } from './recipe_schema.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BLENDER_ISOLATION_FLAGS = Object.freeze([
  '--background',
  '--factory-startup',
  '--disable-autoexec',
]);
export const PYTHON_EXIT_CODE = '3';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
export const BUILD_SCRIPT_PATH = join(PLUGIN_DIR, 'scripts', 'build_stylized_prop.py');
export const READBACK_SCRIPT_PATH = join(PLUGIN_DIR, 'scripts', 'readback_stylized_prop.py');

function isFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function sha256FileSync(filePath) {
  const buf = readFileSync(filePath);
  return `sha256:${createHash('sha256').update(buf).digest('hex')}`;
}

export function resolveBlenderExecutable(options = {}) {
  const env = options.env ?? process.env;
  const exeName = process.platform === 'win32' ? 'blender.exe' : 'blender';

  if (options.blenderBin) {
    return isFile(options.blenderBin) ? resolve(options.blenderBin) : null;
  }
  if (env.MAHO_BLENDER_BIN && isFile(env.MAHO_BLENDER_BIN)) {
    return resolve(env.MAHO_BLENDER_BIN);
  }
  const dirs = [];
  if (options.blenderDir) dirs.push(options.blenderDir);
  if (env.MAHO_BLENDER_DIR) dirs.push(env.MAHO_BLENDER_DIR);
  if (env.PATH) dirs.push(...env.PATH.split(delimiter).filter(Boolean));

  for (const dir of dirs) {
    const direct = join(dir, exeName);
    if (isFile(direct)) return resolve(direct);
  }
  return null;
}

export function runBlenderScript({
  blenderExecutable,
  scriptPath,
  args = [],
  timeoutMs = 240000,
}) {
  return new Promise((resolvePromise) => {
    if (!blenderExecutable || !isAbsolute(blenderExecutable) || !isFile(blenderExecutable)) {
      resolvePromise({
        ok: false,
        exitCode: -1,
        stdout: '',
        stderr: 'Blender executable not found or not absolute',
        timedOut: false,
        durationMs: 0,
      });
      return;
    }

    const argv = [
      ...BLENDER_ISOLATION_FLAGS,
      '--python-exit-code',
      PYTHON_EXIT_CODE,
      '--python',
      scriptPath,
      '--',
      ...args,
    ];

    const started = Date.now();
    const child = spawn(blenderExecutable, argv, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    child.on('error', (error) => {
      clearTimeout(timer);
      resolvePromise({
        ok: false,
        exitCode: -1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: `${Buffer.concat(stderrChunks).toString('utf8')}\n${error.message}`,
        timedOut,
        durationMs: Date.now() - started,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({
        ok: code === 0 && !timedOut,
        exitCode: code ?? -1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        durationMs: Date.now() - started,
      });
    });
  });
}

export async function buildAndInspectProp({
  recipe,
  outDir,
  blenderExecutable,
  renderViews = true,
  timeoutMs = 240000,
}) {
  const checked = validatePropRecipe(recipe);
  if (checked.statusType !== 'Accepted') return { ...checked, stage: 'Validation' };
  recipe = checked.recipe;
  const absOut = resolve(outDir);
  mkdirSync(dirname(absOut), { recursive: true });
  mkdirSync(absOut);

  const requestPath = join(absOut, 'build-request.json');
  const buildSummaryPath = join(absOut, 'build-summary.json');
  const blendPath = join(absOut, `${recipe.propId}.blend`);
  const rendersDir = join(absOut, 'renders');
  const readbackPath = join(absOut, 'readback-report.json');

  const requestDoc = {
    requestVersion: '1.0.0',
    recipe,
    blendPath,
    rendersDir,
    renderViews: Boolean(renderViews),
  };
  writeFileSync(requestPath, JSON.stringify(requestDoc, null, 2) + '\n', 'utf8');

  const buildRun = await runBlenderScript({
    blenderExecutable,
    scriptPath: BUILD_SCRIPT_PATH,
    args: [requestPath, buildSummaryPath],
    timeoutMs,
  });

  const buildSummary = existsSync(buildSummaryPath)
    ? JSON.parse(readFileSync(buildSummaryPath, 'utf8'))
    : null;

  if (!buildRun.ok || !existsSync(blendPath)) {
    return {
      statusType: 'Failed',
      stage: 'Build',
      buildRun,
      buildSummary,
      readback: null,
      blendPath,
    };
  }

  // Independent process reopen & readback verification
  const readbackRequestPath = join(absOut, 'readback-request.json');
  writeFileSync(
    readbackRequestPath,
    JSON.stringify({ blendPath, rendersDir, propId: recipe.propId }, null, 2) + '\n',
    'utf8',
  );

  const readbackRun = await runBlenderScript({
    blenderExecutable,
    scriptPath: READBACK_SCRIPT_PATH,
    args: [readbackRequestPath, readbackPath],
    timeoutMs: Math.min(timeoutMs, 120000),
  });

  const readback = existsSync(readbackPath)
    ? JSON.parse(readFileSync(readbackPath, 'utf8'))
    : null;

  return {
    statusType: readbackRun.ok && readback?.statusType === 'Ok' ? 'Ok' : 'Failed',
    stage: readbackRun.ok ? 'Complete' : 'Readback',
    buildRun,
    buildSummary,
    readbackRun,
    readback,
    blendPath,
    blendDigest: existsSync(blendPath) ? sha256FileSync(blendPath) : null,
    rendersDir,
  };
}
