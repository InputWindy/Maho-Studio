// Orthographic capture of self-contained static assets. Only a fresh directory
// receives outputs. Native paths are private launch inputs, never camera IDs.
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildBlenderCommand, createNodeProcessRunner, detectBlenderBinary, findMarker,
  normalizeProcessResult, sha256File,
} from '../session/process_port.mjs';

const scriptPath = fileURLToPath(new URL('./frame.py', import.meta.url));

function fail(code, message) {
  throw Object.assign(new Error(code + ': ' + message), { code });
}

function check(ok, message) {
  if (!ok) fail('InvalidInput', message);
}

function items(values, field, convert) {
  check(Array.isArray(values) && values.length > 0, field + ' list must be nonempty');
  const ids = new Set();
  return Array.from(values, (value, index) => {
    const id = value?.[field];
    check(typeof id === 'string' && id && id === id.trim() && !/\p{Cc}/u.test(id) && !ids.has(id),
      field + ' must be unique, nonempty text without control characters or outer whitespace');
    ids.add(id);
    return convert(value, index);
  });
}

function absolute(path) {
  check(typeof path === 'string' && isAbsolute(path) && !path.includes('\0'), 'absolute path required');
  return resolve(path);
}

async function verifySources(revisions) {
  for (const { revisionId, sourceBlendPath, expectedSourceSha256 } of revisions) {
    if (!(await stat(sourceBlendPath)).isFile() || await sha256File(sourceBlendPath) !== expectedSourceSha256) {
      fail('SourceDigestMismatch', revisionId);
    }
  }
}

async function runNative(folder, settings, environment, timeoutMs) {
  const discovery = detectBlenderBinary({ environment });
  if (discovery.statusType !== 'Found') fail('ToolMissing', discovery.diagnostics[0].message);
  await mkdir(dirname(folder), { recursive: true });
  try {
    await mkdir(folder);
  } catch (error) {
    if (error.code === 'EEXIST') fail('OutputExists', 'a fresh framing directory is required');
    throw error;
  }

  const requestPath = join(folder, 'request.json');
  const command = buildBlenderCommand({
    roleType: 'Build', executablePath: discovery.binaryPath, scriptPath, arguments: [requestPath],
  });
  await writeFile(requestPath, JSON.stringify(settings), { flag: 'wx' });
  try {
    const result = normalizeProcessResult(await createNodeProcessRunner()({
      ...command, cwd: folder, environment, timeoutMs,
    }));
    if (result.timedOut) fail('FramingTimeout', 'native preparation exceeded the time limit');
    if (result.exitCode !== 0 || result.spawnErrorCode || result.signalType) {
      const issue = findMarker(result.stdout, 'FRAMING_ERROR');
      fail(issue?.code ?? 'FramingFailed', issue?.message ?? result.spawnErrorCode ??
        (result.stderr + result.stdout).slice(-1600));
    }
    return JSON.parse(await readFile(join(folder, 'readback.json'), 'utf8'));
  } finally {
    await unlink(requestPath);
  }
}

/**
 * Each angle is measured in degrees from -Y towards +X, elevation above XY.
 * The margin is a fraction of each dimension, per side. All outputs use square pixels.
 * A rejected attempt never produces the completed framing.json receipt.
 */
export async function prepareFramedRevisions({
  revisions, views, resolution, margin, lightingType, outputDirectory, environment = process.env,
  timeoutMs = 600000,
}) {
  const folder = absolute(outputDirectory);
  const { width, height } = resolution ?? {};
  check([width, height].every(n => Number.isInteger(n) && n >= 4 && n <= 16384),
    'each resolution dimension must be an integer between 4 and 16384');
  check(Number.isFinite(margin) && margin > 0 && margin < 0.5, 'expected 0 < margin < 0.5');
  check(['Studio', 'Preserve'].includes(lightingType), 'lightingType must be Studio or Preserve');
  check(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2147483647, 'invalid timeoutMs');
  const inputs = items(revisions, 'revisionId', ({ revisionId, sourceBlendPath, expectedSourceSha256 }, i) => {
    const path = absolute(sourceBlendPath);
    check(/\.blend$/i.test(path), 'expected .blend source');
    check(typeof expectedSourceSha256 === 'string' && /^sha256:[a-f0-9]{64}$/.test(expectedSourceSha256),
      'expectedSourceSha256 must be a SHA-256 digest');
    return { revisionId, sourceBlendPath: path, expectedSourceSha256, file: 'revision-' + (i + 1) + '.blend' };
  });
  const cameras = items(views, 'viewId', ({ viewId, azimuthDeg, elevationDeg }, i) => {
    check(Number.isFinite(azimuthDeg) && Number.isFinite(elevationDeg) && Math.abs(elevationDeg) <= 90,
      'angles must be finite, elevation must be between -90 and 90 degrees');
    return { viewId, azimuthDeg, elevationDeg, cameraName: 'Framed_' + (i + 1) };
  });
  const capture = { resolution: { width, height }, margin, lightingType, views: cameras };
  await verifySources(inputs);
  let record;
  try {
    record = await runNative(folder, { ...capture, revisions: inputs }, environment, timeoutMs);
  } finally {
    await verifySources(inputs);
  }
  if (record.revisions?.length !== inputs.length) fail('InvalidReadback', 'incomplete revision inventory');
  const copies = [];
  for (const [i, input] of inputs.entries()) {
    const item = record.revisions[i];
    const path = join(folder, input.file);
    const digest = await sha256File(path);
    if (item.revisionId !== input.revisionId || item.copySha256 !== digest ||
        item.views?.length !== cameras.length) fail('InvalidReadback', input.revisionId);
    for (const [j, view] of item.views.entries()) {
      if (view.cameraName !== cameras[j].cameraName ||
          ![view.left, view.right, view.top, view.bottom].every(x => Number.isFinite(x) && x >= margin) ||
          !(view.clipStart < view.nearest && view.nearest <= view.farthest && view.farthest < view.clipEnd) ||
          JSON.stringify(view.matrix) !== JSON.stringify(record.revisions[0].views[j].matrix) ||
          view.orthoScale !== record.revisions[0].views[j].orthoScale) {
        fail('InvalidReadback', 'camera coverage or pose mismatch for ' + view.cameraName);
      }
    }
    copies.push({ revisionId: input.revisionId, sourceBlendPath: path, expectedSourceSha256: digest });
  }
  const evidencePath = join(folder, 'framing.json');
  await writeFile(evidencePath, JSON.stringify({ ...capture, ...record }, null, 2) + '\n', { flag: 'wx' });
  return { revisions: copies, views: cameras.map(({ viewId, cameraName }) => ({ viewId, cameraName })), evidencePath };
}
