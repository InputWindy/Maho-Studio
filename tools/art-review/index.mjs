// The output root stays private. Only the C14 documents are review packages.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep, win32 } from 'node:path';
import { canonicalDigest, DIGEST_REGEX } from '../../sdk/index.mjs';
import { sha256File } from '../../plugins/blender/session/index.mjs';
import {
  auditExperimentResult, executeRenderExperiment, readPngSummary, validateFixedConditions, validateRenderExperimentSpec,
} from '../../plugins/blender/render/index.mjs';
import {
  buildComparisonReport, scanValueForLeaks, verifyComparisonReport,
} from '../review-report/index.mjs';

function check(ok, code, field) {
  if (!ok) throw Object.assign(new Error(code + ': ' + field), { code, reviewField: field });
}

function fields(value, allowed, field) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key)), 'InvalidFields', field);
}

function identities(entries, id, allowed) {
  check(Array.isArray(entries) && entries.length > 0, 'MissingEntries', id);
  const seen = new Set();
  for (const entry of entries) {
    fields(entry, [id, 'label', ...allowed], id);
    const value = entry[id];
    check(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value), 'InvalidId', id);
    check(!seen.has(value), 'DuplicateId', id);
    seen.add(value);
  }
}

function validate(plan) {
  fields(plan, ['title', 'revisions', 'views', 'framing', 'fixedConditions'], 'plan');
  identities(plan.revisions, 'revisionId', ['sourceBlendPath', 'expectedSourceSha256', 'approvedForShare']);
  // C14 excludes unapproved bytes from both documents. Refuse the whole request
  // before opening any source rather than silently changing a comparison set.
  for (const [i, entry] of plan.revisions.entries()) {
    check(entry.approvedForShare === true, 'ShareApprovalRequired', 'revisions[' + i + '].approvedForShare');
    const path = entry.sourceBlendPath;
    check(typeof path === 'string' && !win32.parse(path).root && /\.blend$/i.test(path) &&
      !/[\x00-\x1f:]/.test(path), 'RelativeBlendRequired', 'revisions[' + i + '].sourceBlendPath');
    if (entry.expectedSourceSha256 !== undefined) {
      check(typeof entry.expectedSourceSha256 === 'string' && DIGEST_REGEX.test(entry.expectedSourceSha256),
        'InvalidSourceDigest', 'revisions[' + i + '].expectedSourceSha256');
    }
  }
  if (plan.framing !== undefined) {
    fields(plan.framing, ['margin', 'lightingType'], 'framing');
    identities(plan.views, 'viewId', ['azimuthDeg', 'elevationDeg']);
  } else {
    identities(plan.views, 'viewId', ['cameraName']);
    check(plan.views.every(v => typeof v.cameraName === 'string'), 'MissingCamera', 'views');
  }
  const leaks = scanValueForLeaks(plan, 'plan');
  check(!leaks.length, leaks[0]?.code, 'plan');
  return validateFixedConditions(plan.fixedConditions);
}

async function lockSources(revisions, base) {
  const locked = [];
  for (const entry of revisions) {
    const sourceBlendPath = resolve(base, entry.sourceBlendPath);
    const expectedSourceSha256 = await sha256File(sourceBlendPath);
    check(entry.expectedSourceSha256 === undefined || entry.expectedSourceSha256 === expectedSourceSha256,
      'SourceDigestMismatch', entry.revisionId);
    locked.push({ revisionId: entry.revisionId, sourceBlendPath, expectedSourceSha256 });
  }
  return locked;
}

function save(file, data) {
  return writeFile(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
}

function aligned(requested, prepared, key) {
  const map = new Map(prepared.map(item => [item[key], item]));
  check(prepared.length === requested.length && requested.every(item => map.has(item[key])),
    'FramingIdentityMismatch', key);
  return requested.map(item => map.get(item[key]));
}

async function capture(spec, directory, options, revisionId) {
  const run = await executeRenderExperiment({
    ...options, spec, outputDirectory: directory, requireSelfContained: true,
  });
  check(run.statusType === 'Completed' && run.comparisonValidityType === 'Valid',
    run.failures[0]?.code ?? run.code, revisionId);
  // Audit the saved evidence against the original declaration and actual PNGs.
  const result = JSON.parse(await readFile(join(directory, 'experiment-result.json'), 'utf8'));
  const audit = auditExperimentResult(result, { spec });
  check(audit.comparisonValidityType === 'Valid', audit.failures[0]?.code, revisionId);
  check(result.frames.length === spec.cameras.length && result.renderedCount === spec.cameras.length &&
    result.conditionCount === spec.cameras.length && result.reusedCount === 0 &&
    DIGEST_REGEX.test(result.sceneSettingsDigest), 'IncompleteExperiment', revisionId);
  return result;
}

function reportFrames(result, revision, views, directory, root) {
  const { colorManagement, resolution, ...fixed } = result.fixedConditionsObserved;
  return views.map(({ viewId, cameraName }) => {
    const frame = result.frames.find(entry => entry.cameraName === cameraName);
    check(frame && DIGEST_REGEX.test(frame.cameraDigest) &&
      resolve(frame.framePath) === resolve(directory, frame.frameFileName), 'MissingEvidence', viewId);
    return {
      revisionId: revision.revisionId, viewId, approvedForShare: revision.approvedForShare,
      // C14 camera identities are portable tokens. Retain the exact digest in
      // the observed facts as well, separate from the view's semantic ID.
      cameraId: frame.cameraDigest.replace(':', '-'),
      assetPath: relative(root, frame.framePath).split(sep).join('/'),
      sha256: frame.frameSha256, bytes: frame.frameBytes, mimeType: 'image/png',
      conditions: {
        ...fixed, ...colorManagement, resolution, resolutionPercentage: resolution.percentage,
        cameraDigest: frame.cameraDigest, sceneSettingsDigest: result.sceneSettingsDigest,
        blenderVersion: result.blenderVersion, blenderBuildHash: result.blenderBuildHash,
      },
    };
  });
}

// C14 deliberately treats image payloads as opaque. Gate the precise bytes
// about to be shared, including compressed text, before building either page.
// C14 rechecks the same digest on its own read, so replacement fails closed.
export function verifyShareablePng(path, { sha256, bytes, frameId }) {
  const image = readPngSummary(path);
  check(image.exists && image.sha256 === sha256 && image.bytes === bytes, 'FrameChanged', frameId);
  check(image.pngSignatureValid && image.iendPresent && image.safeChunks === true, 'UnsafePngMetadata', frameId);
}

async function packageReview(input, root) {
  for (const frame of input.frames) verifyShareablePng(join(root, frame.assetPath), frame);
  const outDir = join(root, 'review');
  const portableOut = join(root, 'review.html');
  const built = await buildComparisonReport({ input, assetRoot: root, outDir, portableOut });
  check(built.statusType === 'Ok',
    built.diagnostics.find(entry => entry.severityType === 'Error')?.code ?? 'ReportRejected', 'C14');
  const { summary, groups } = built.value;
  const expected = input.views.length * input.revisions.length;
  check(summary.packagedFrameCount === expected && summary.cellCount === input.views.length &&
    groups.length === input.views.length, 'IncompleteComparison', 'C14');
  for (const path of [outDir, portableOut]) {
    const checked = await verifyComparisonReport(path);
    check(checked.statusType === 'Ok' && checked.checkedImageCount === expected, 'ReportVerificationFailed', 'C14');
    const byId = new Map(checked.images.map(image => [image.frameId, image]));
    for (const frame of input.frames) {
      const actual = byId.get(frame.frameId);
      check(actual?.sha256 === frame.sha256 && actual.bytes === frame.bytes, 'PackagedFrameMismatch', frame.frameId);
    }
  }
  return {
    statusType: summary.comparableCellCount === input.views.length ? 'Ok' : 'Incomparable',
    local: 'review/index.html', portable: 'review.html', summary,
    views: groups.map(({ viewId, comparabilityType, cells }) => ({
      viewId, comparabilityType,
      differences: cells.flatMap(cell => cell.reasons.map(({ reasonCode, field }) => ({ reasonCode, field }))),
    })),
  };
}

export async function runArtReview({ planPath, outputDirectory, environment, timeoutMs }) {
  const path = resolve(planPath);
  const plan = JSON.parse(await readFile(path, 'utf8'));
  const fixedConditions = validate(plan);
  const root = resolve(outputDirectory);
  const sources = await lockSources(plan.revisions, dirname(path));
  const options = { environment, timeoutMs };
  const record = {
    planDigest: canonicalDigest(plan), framingType: plan.framing ? 'Automatic' : 'Native',
    revisions: sources.map(({ revisionId, expectedSourceSha256 }) => ({ revisionId, sourceSha256: expectedSourceSha256 })),
  };

  await mkdir(dirname(root), { recursive: true });
  await mkdir(root);
  try {
    const evidence = join(root, 'evidence');
    await mkdir(evidence);
    await save(join(evidence, 'plan.json'), plan);
    let revisions = sources;
    let views = plan.views;
    if (plan.framing) {
      const { prepareFramedRevisions } = await import('../../plugins/blender/framing/index.mjs');
      const prepared = await prepareFramedRevisions({
        ...options, ...plan.framing, revisions: sources,
        views: views.map(({ viewId, azimuthDeg, elevationDeg }) => ({ viewId, azimuthDeg, elevationDeg })),
        resolution: fixedConditions.resolution, outputDirectory: join(evidence, 'framing'),
      });
      revisions = aligned(sources, prepared.revisions, 'revisionId');
      views = aligned(views, prepared.views, 'viewId');
      record.framingEvidence = relative(root, prepared.evidencePath).split(sep).join('/');
    }
    const input = {
      title: plan.title, frames: [],
      revisions: plan.revisions.map(({ revisionId, label }) => ({ revisionId, label })),
      views: plan.views.map(({ viewId, label }) => ({ viewId, label })),
    };
    for (const [index, source] of revisions.entries()) {
      const { revisionId, sourceBlendPath, expectedSourceSha256 } = source;
      const spec = validateRenderExperimentSpec({
        sourceBlendPath, expectedSourceSha256, fixedConditions, cameras: views.map(v => v.cameraName),
      });
      const subdir = 'evidence/render-' + (index + 1);
      const directory = join(root, subdir);
      const entry = record.revisions[index];
      entry.renderSourceSha256 = expectedSourceSha256;
      entry.renderDirectory = subdir;
      const result = await capture(spec, directory, options, revisionId);
      entry.resultSha256 = await sha256File(join(directory, 'experiment-result.json'));
      for (const frame of reportFrames(result, plan.revisions[index], views, directory, root)) {
        input.frames.push({ frameId: 'f' + (input.frames.length + 1), ...frame });
      }
    }
    await lockSources(sources, dirname(path));
    await save(join(evidence, 'comparison-request.json'), input);
    Object.assign(record, await packageReview(input, root));
  } catch (error) {
    await save(join(root, 'review.json'), { ...record, statusType: 'Failed', code: error.code ?? 'ReviewFailed' });
    throw error;
  }
  await save(join(root, 'review.json'), record);
  return record;
}
