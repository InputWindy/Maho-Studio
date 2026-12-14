// C26 — instance scatter: public surface of the Blender scatter plugin layer.
//
// `executeScatter` is the whole native mechanism:
//
//   1. validate the specification against the scene environment and refuse a
//      missing or unapproved asset before any process starts;
//   2. plan the candidate table in JavaScript, where every attribute is a pure
//      function of a stable candidate identity (C19);
//   3. run `scatter_scene.py` in a fresh `--background --factory-startup
//      --disable-autoexec` process: it builds or opens the support geometry,
//      queries a real `BVHTree`, applies the four rejection categories and
//      creates linked-mesh-data instances in `Scatter/<regionId>`;
//   4. run `readback_scatter_scene.py` in a *second* fresh process that opens the
//      saved bytes and enumerates the instances, their stable properties, their
//      real world transforms, their support relation and the mesh datablock
//      sharing;
//   5. verify the readback against the scatter summary, then build a C19 region
//      transform summary so a local edit can be diffed with `diffRegionSummaries`.
//
// `evaluateScatterCpu` is the same acceptance pipeline against parsed meshes, so
// the four rejection categories are unit-testable without a DCC, and a machine
// without Blender still gets an honest `ToolMissing` answer.
//
// A shortfall against the declared density is reported as `DensityTargetUnmet`.
// It is never filled by ignoring an exclusion, allowing an overlap or
// substituting an asset.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import {
  diffRegionSummaries,
  summarizeRegionTransforms,
  RANDOM_ALGO_VERSION,
} from '../../../sdk/random/index.mjs';

import {
  REJECTION_CODES,
  REJECTION_CODE_LIST,
  REJECTION_DETAIL_TYPES,
  SCATTER_ALGO_VERSION,
  SCATTER_ATTRIBUTE_IDS,
  SCATTER_ATTRIBUTE_LIST,
  SCATTER_FORWARD_AXIS,
  SCATTER_SCHEMA_ID,
  SCATTER_SPEC_VERSION,
  SCATTER_UP_AXIS,
  ScatterValidationError,
  environmentDigestOf,
  scatterSpecDigestOf,
  validateSceneEnvironment,
  validateScatterSpec,
} from './scatter_schema.mjs';
import {
  PLANNER_VERSION,
  candidateInstanceId,
  planDigestOf,
  planScatter,
} from './planner.mjs';
import { SPATIAL_KERNEL_VERSION, evaluateScatterCpu } from './spatial_cpu.mjs';
import {
  buildBlenderCommand,
  createNodeProcessRunner,
  detectBlenderBinary,
  findMarker,
  normalizeProcessResult,
  sha256File,
} from '../session/index.mjs';

export const SCATTER_REQUEST_VERSION = '1.0.0';
export const EXECUTOR_ID = 'studio.blender.scatter/1.0';
export const SCATTER_DONE_MARKER = 'MAHO_SCATTER_DONE';
export const SCATTER_FAILURE_MARKER = 'MAHO_SCATTER_FAILURE';
export const SCATTER_READBACK_DONE_MARKER = 'MAHO_SCATTER_READBACK_DONE';
export const SCATTER_READBACK_FAILURE_MARKER = 'MAHO_SCATTER_READBACK_FAILURE';
export const TRANSFORM_TOLERANCE = 1e-4;

const SCRIPT_DIRECTORY = join(import.meta.dirname, 'scripts');
const SCATTER_SCRIPT = join(SCRIPT_DIRECTORY, 'scatter_scene.py');
const READBACK_SCRIPT = join(SCRIPT_DIRECTORY, 'readback_scatter_scene.py');

const DEFAULT_SCATTER_TIMEOUT_MS = 600000;
const DEFAULT_READBACK_TIMEOUT_MS = 300000;
const REQUEST_FILE_NAME = 'scatter-request.json';
const SUMMARY_FILE_NAME = 'scatter-summary.json';
const READBACK_FILE_NAME = 'scatter-readback.json';

const SURFACE_EDIT_TYPES = Object.freeze(['Raise', 'Hole']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function diagnostic(code, message, severityType = 'Error') {
  return { code, severityType, message };
}

function ensureDirectory(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

function writeJsonFile(path, document) {
  ensureDirectory(dirname(path));
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8' });
}

function readJsonFile(path) {
  const text = readFileSync(path, 'utf8');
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

function stderrTail(stderr, limit = 1600) {
  const text = String(stderr ?? '').trim();
  return text.length <= limit ? text : text.slice(text.length - limit);
}

// ---------------------------------------------------------------------------------------------
// Request assembly
// ---------------------------------------------------------------------------------------------

function normalizeSurfaceEdits(edits, scene, hasBaseline) {
  if (edits === undefined || edits === null) return [];
  if (!Array.isArray(edits)) throw new ScatterValidationError('scatter.surface-edit', 'surfaceEdits must be an array');
  if (edits.length > 0 && !hasBaseline) {
    throw new ScatterValidationError(
      'scatter.surface-edit',
      'surfaceEdits modify a project that already exists; declare baselineBlendPath or build the geometry from the scene environment instead',
    );
  }
  const surfaceNames = new Set(scene.surfaceNames);
  return edits.map((edit, index) => {
    const path = `surfaceEdits[${index}]`;
    if (!isPlainObject(edit)) throw new ScatterValidationError('scatter.surface-edit', `${path} must be a plain object`, path);
    if (!SURFACE_EDIT_TYPES.includes(edit.editType)) {
      throw new ScatterValidationError('scatter.surface-edit', `${path}.editType must be one of ${SURFACE_EDIT_TYPES.join(', ')}`, path);
    }
    if (typeof edit.objectName !== 'string' || !surfaceNames.has(edit.objectName)) {
      throw new ScatterValidationError(
        'scatter.surface-edit',
        `${path}.objectName must name a support or exclusion object of the scene environment`,
        path,
      );
    }
    if (edit.editType === 'Raise') {
      if (typeof edit.deltaZ !== 'number' || !Number.isFinite(edit.deltaZ)) {
        throw new ScatterValidationError('scatter.surface-edit', `${path}.deltaZ must be a finite number`, path);
      }
      return Object.freeze({ editType: 'Raise', objectName: edit.objectName, deltaZ: edit.deltaZ });
    }
    if (!Array.isArray(edit.center) || edit.center.length !== 2 || !Array.isArray(edit.size) || edit.size.length !== 2) {
      throw new ScatterValidationError('scatter.surface-edit', `${path}.center and ${path}.size must be two element arrays`, path);
    }
    const numbers = [...edit.center, ...edit.size];
    if (numbers.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
      throw new ScatterValidationError('scatter.surface-edit', `${path} must carry finite numbers`, path);
    }
    if (!(edit.size[0] > 0) || !(edit.size[1] > 0)) {
      throw new ScatterValidationError('scatter.surface-edit', `${path}.size must be positive on both axes`, path);
    }
    return Object.freeze({
      editType: 'Hole',
      objectName: edit.objectName,
      center: Object.freeze([edit.center[0], edit.center[1]]),
      size: Object.freeze([edit.size[0], edit.size[1]]),
    });
  });
}

function buildScatterRequest(options) {
  const { spec, scene, plan, planDigest, targetPath, baselineBlendPath, surfaceEdits } = options;
  const regions = spec.regions.map((region) => ({
    regionId: region.regionId,
    targetSurfaces: [...region.targetSurfaces],
    exclusionVolumes: region.exclusionVolumes.map((volume) => ({ ...volume })),
    candidateRule: {
      ruleType: region.candidateRule.ruleType,
      cellCount: [...region.candidateRule.cellCount],
      jitterFraction: region.candidateRule.jitterFraction,
    },
    density: { ...region.density },
    maxSlopeDeg: region.maxSlopeDeg,
    minSpacing: region.minSpacing,
    supportTolerance: region.supportTolerance,
    supportProbe: { startZ: region.supportProbe.startZ, maxDistance: region.supportProbe.maxDistance },
    footprintSampleCount: region.footprintSampleCount,
    area: { origin: [...region.area.origin], size: [...region.area.size] },
  }));
  const assets = spec.approvedAssets.map((asset) => ({
    assetId: asset.assetId,
    contentDigest: asset.contentDigest,
    footprintRadius: asset.footprintRadius,
    prototypeHeight: asset.prototypeHeight,
    geometry: asset.geometry,
  }));
  const candidates = plan.regions.flatMap((region) => region.candidates.map((candidate) => ({
    regionId: candidate.regionId,
    instanceId: candidate.instanceId,
    objectName: candidate.objectName,
    assetId: candidate.assetId,
    footprintRadius: candidate.footprintRadius,
    prototypeHeight: candidate.prototypeHeight,
    position: [...candidate.position],
    attributes: {
      posU: candidate.attributes.posU,
      posV: candidate.attributes.posV,
      yawDeg: candidate.attributes.yawDeg,
      pitchDeg: candidate.attributes.pitchDeg,
      rollDeg: candidate.attributes.rollDeg,
      scale: candidate.attributes.scale,
      assetChoice: candidate.attributes.assetChoice,
    },
  })));
  return {
    requestVersion: SCATTER_REQUEST_VERSION,
    schemaId: SCATTER_SCHEMA_ID,
    specDigest: scatterSpecDigestOf(spec),
    planDigest,
    coordinateConvention: { upAxis: SCATTER_UP_AXIS, forwardAxis: SCATTER_FORWARD_AXIS },
    targetPath,
    baselineBlendPath,
    surfaceEdits,
    environment: {
      surfaces: scene.surfaces.map((surface) => ({
        objectName: surface.objectName,
        vertices: surface.vertices.map((vertex) => [...vertex]),
        faces: surface.faces.map((face) => [...face]),
      })),
      exclusionMeshes: scene.exclusionMeshes.map((mesh) => ({
        objectName: mesh.objectName,
        vertices: mesh.vertices.map((vertex) => [...vertex]),
        faces: mesh.faces.map((face) => [...face]),
      })),
    },
    regions,
    assets,
    candidates,
  };
}

// ---------------------------------------------------------------------------------------------
// Process invocation
// ---------------------------------------------------------------------------------------------

async function invoke(runner, command, options) {
  const request = {
    roleType: command.roleType,
    executablePath: command.executablePath,
    argv: [...command.argv],
    shell: false,
    cwd: options.workingDirectory ?? command.workingDirectory ?? null,
    environment: options.processEnvironment ?? process.env,
    timeoutMs: options.timeoutMs,
    signal: options.signal ?? null,
  };
  let result;
  try {
    result = await runner(request);
  } catch (error) {
    return {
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
    return { request, result: normalizeProcessResult(result, { roleType: command.roleType }) };
  } catch (error) {
    return {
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
// Verification
// ---------------------------------------------------------------------------------------------

function angularDifference(left, right) {
  const raw = Math.abs(left - right) % 360;
  return Math.min(raw, 360 - raw);
}

function transformDifference(declared, observed) {
  let maximum = 0;
  for (let axis = 0; axis < 3; axis += 1) {
    maximum = Math.max(maximum, Math.abs(declared.translation[axis] - observed.translation[axis]));
  }
  for (let axis = 0; axis < 3; axis += 1) {
    maximum = Math.max(maximum, angularDifference(declared.rotationDeg[axis], observed.rotationDeg[axis]));
  }
  for (let axis = 0; axis < 3; axis += 1) {
    maximum = Math.max(maximum, Math.abs(declared.scale[axis] - observed.scale[axis]));
  }
  return maximum;
}

function verifyScatterReadback(context) {
  const { spec, plan, summary, readback, targetSha256, targetPath } = context;
  const checks = [];
  const push = (code, passed, subject, message, severityType = 'Error') => {
    checks.push({ code, statusType: passed ? 'Passed' : 'Failed', subject, message, severityType });
  };

  push(
    'ReadbackOpenedProject',
    readback.statusType === 'Read',
    'readback.statusType',
    readback.statusType === 'Read' ? 'the independent process opened the saved project' : `the readback reports ${String(readback.statusType)}`,
  );
  const lossEntries = Array.isArray(readback.lossReport?.entries) ? readback.lossReport.entries : [];
  push(
    'ReadbackLossReportEmpty',
    lossEntries.length === 0,
    'readback.lossReport',
    lossEntries.length === 0 ? 'the readback reported no loss' : `the readback reported ${lossEntries.length} loss entr(ies)`,
  );
  const sameBytes = typeof readback.fileSha256 === 'string'
    && readback.fileSha256 === summary.targetSha256
    && readback.fileSha256 === targetSha256;
  push(
    'ProjectBytesMatch',
    sameBytes,
    'readback.fileSha256',
    sameBytes ? 'the reopened bytes are the scattered bytes' : `the readback hashed ${String(readback.fileSha256)}`,
  );

  const regionIds = spec.regionIds;
  const collectionPaths = new Set((readback.collections ?? []).map((entry) => entry.path));
  const missingCollections = regionIds.filter((regionId) => !collectionPaths.has(`Scatter/${regionId}`));
  push(
    'ScatterCollectionsPresent',
    missingCollections.length === 0,
    'readback.collections',
    missingCollections.length === 0
      ? `every region has its Scatter/<regionId> collection`
      : `missing collections: ${missingCollections.map((regionId) => `Scatter/${regionId}`).join(', ')}`,
  );

  const readbackInstances = Array.isArray(readback.instances) ? readback.instances : [];
  const summaryInstances = Array.isArray(summary.instances) ? summary.instances : [];
  const keyOf = (entry) => `${entry.regionId}\u0000${entry.instanceId}`;
  const readbackByKey = new Map(readbackInstances.map((entry) => [keyOf(entry), entry]));
  const summaryByKey = new Map(summaryInstances.map((entry) => [keyOf(entry), entry]));
  const missing = [...summaryByKey.keys()].filter((key) => !readbackByKey.has(key));
  const unexpected = [...readbackByKey.keys()].filter((key) => !summaryByKey.has(key));
  push(
    'InstanceIdentitySetsMatch',
    missing.length === 0 && unexpected.length === 0,
    'readback.instances',
    missing.length === 0 && unexpected.length === 0
      ? `${readbackInstances.length} instance(s) carry exactly the planned stable identities`
      : `${missing.length} planned instance(s) are absent and ${unexpected.length} unexpected instance(s) exist`,
  );

  let propertyMismatch = null;
  let worstDifference = 0;
  let worstInstanceId = null;
  for (const [key, declared] of summaryByKey) {
    const observed = readbackByKey.get(key);
    if (observed === undefined) continue;
    if (observed.assetId !== declared.assetId) {
      propertyMismatch = `${declared.instanceId}: asset ${String(observed.assetId)} instead of ${declared.assetId}`;
      break;
    }
    if (observed.supportObject !== declared.supportObject) {
      propertyMismatch = `${declared.instanceId}: support ${String(observed.supportObject)} instead of ${declared.supportObject}`;
      break;
    }
    if (typeof observed.supportZ !== 'number' || Math.abs(observed.supportZ - declared.supportZ) > TRANSFORM_TOLERANCE) {
      propertyMismatch = `${declared.instanceId}: support height ${String(observed.supportZ)} instead of ${declared.supportZ}`;
      break;
    }
    const difference = transformDifference(declared, observed);
    if (difference > worstDifference) {
      worstDifference = difference;
      worstInstanceId = declared.instanceId;
    }
  }
  push(
    'StablePropertiesMatch',
    propertyMismatch === null,
    'readback.instances[*].stableProperties',
    propertyMismatch === null ? 'every instance keeps its approved asset and support relation' : propertyMismatch,
  );
  push(
    'TransformWithinTolerance',
    propertyMismatch !== null || worstDifference <= TRANSFORM_TOLERANCE,
    'readback.instances[*].transform',
    worstInstanceId === null
      ? 'no instance transform was compared'
      : `the largest declared-to-observed difference is ${worstDifference.toExponential(3)} at ${worstInstanceId}, tolerance ${TRANSFORM_TOLERANCE}`,
  );

  const instanceCountByAsset = new Map();
  for (const entry of readbackInstances) {
    instanceCountByAsset.set(entry.assetId, (instanceCountByAsset.get(entry.assetId) ?? 0) + 1);
  }
  const shared = Array.isArray(readback.sharedMeshData) ? readback.sharedMeshData : [];
  const sharingProblems = [];
  for (const block of shared) {
    if (block.users !== block.instanceCount) {
      sharingProblems.push(`${block.meshDataName} has ${String(block.users)} user(s) for ${String(block.instanceCount)} instance(s)`);
    }
  }
  if (shared.length !== instanceCountByAsset.size) {
    sharingProblems.push(`${shared.length} mesh datablock(s) for ${instanceCountByAsset.size} used asset(s)`);
  }
  push(
    'SharedMeshDataCollapsed',
    sharingProblems.length === 0,
    'readback.sharedMeshData',
    sharingProblems.length === 0
      ? `${shared.length} mesh datablock(s) are shared by every instance of their asset`
      : sharingProblems.join('; '),
  );

  const densityReports = (summary.regions ?? []).map((region) => region.densityReport);
  const unmet = densityReports.filter((report) => report.statusType === 'Unmet');
  const exceeded = densityReports.filter((report) => report.statusType === 'Exceeded');
  // A density shortfall or over-shoot is a declared outcome, not a structural
  // failure: the scatter itself is verified, and the target report makes the
  // whole result `Incomplete` rather than `Failed`.
  push(
    'DensityTargetsMet',
    unmet.length === 0 && exceeded.length === 0,
    'summary.regions[*].densityReport',
    unmet.length === 0 && exceeded.length === 0
      ? 'every region met its declared density'
      : [
        ...unmet.map((report) => `${report.regionId}: ${report.placedCount} of ${report.requiredCount} required`),
        ...exceeded.map((report) => `${report.regionId}: ${report.placedCount} above maximum ${report.maximumCount}`),
      ].join('; '),
    'Warning',
  );

  const planCandidateCount = plan.candidateCount;
  push(
    'CandidateTableCovered',
    readbackInstances.length + (summary.regions ?? []).reduce((total, region) => total + region.rejectionCounts.total, 0) === planCandidateCount,
    'summary.regions[*].rejectionCounts',
    `${readbackInstances.length} placed + ${(summary.regions ?? []).reduce((total, region) => total + region.rejectionCounts.total, 0)} rejected of ${planCandidateCount} planned candidate(s)`,
  );

  const failed = checks.filter((check) => check.statusType === 'Failed' && (check.severityType ?? 'Error') === 'Error');
  const warnings = checks.filter((check) => check.statusType === 'Failed' && check.severityType === 'Warning');
  return {
    statusType: failed.length === 0 ? 'Verified' : 'Failed',
    checks,
    passedCount: checks.length - failed.length - warnings.length,
    failedCount: failed.length,
    warningCount: warnings.length,
    checkCount: checks.length,
    lossReport: { entries: [...lossEntries] },
    unmetDensityRegionIds: unmet.map((report) => report.regionId),
    exceededDensityRegionIds: exceeded.map((report) => report.regionId),
    path: targetPath,
  };
}

// ---------------------------------------------------------------------------------------------
// Result assembly
// ---------------------------------------------------------------------------------------------

function summarizeCpu(cpuEvaluation) {
  return summarizeRegionTransforms(cpuEvaluation.instances.map((instance) => ({
    regionId: instance.regionId,
    instanceId: instance.instanceId,
    transform: {
      translation: instance.transform.translation,
      rotation: instance.transform.rotationDeg,
      scale: instance.transform.scale,
    },
  })));
}

function summarizeReadback(readback) {
  return summarizeRegionTransforms((readback.instances ?? []).map((instance) => ({
    regionId: instance.regionId,
    instanceId: instance.instanceId,
    transform: {
      translation: instance.translation,
      rotation: instance.rotationDeg,
      scale: instance.scale,
    },
  })));
}

function aggregateCounts(regions) {
  const counts = {};
  for (const code of REJECTION_CODE_LIST) counts[code] = 0;
  counts.total = 0;
  const details = {};
  for (const region of regions ?? []) {
    for (const code of REJECTION_CODE_LIST) counts[code] += region.rejectionCounts?.[code] ?? 0;
    counts.total += region.rejectionCounts?.total ?? 0;
    for (const [detail, count] of Object.entries(region.rejectionDetailCounts ?? {})) {
      details[detail] = (details[detail] ?? 0) + count;
    }
  }
  return { counts, details };
}

function groundingEvidenceOf(regions) {
  const evidence = [];
  for (const region of regions ?? []) {
    for (const instance of region.instances ?? []) {
      evidence.push({
        regionId: instance.regionId,
        instanceId: instance.instanceId,
        supportObject: instance.supportObject,
        hitPoint: instance.hitPoint,
        surfaceNormal: instance.supportNormal,
        slopeDeg: instance.slopeDeg,
        footprintSpread: instance.footprintSpread,
        supportZ: instance.supportZ,
        distanceToSupport: 0,
      });
    }
  }
  return evidence;
}

function rejectionEvidenceOf(regions) {
  const entries = [];
  for (const region of regions ?? []) {
    for (const rejection of region.rejections ?? []) entries.push(rejection);
  }
  return entries;
}

/**
 * Scatter approved instances onto real support geometry and verify the result.
 *
 * `options.scene` is the scene environment (parsed support and exclusion meshes);
 * `options.processEnvironment` is the environment handed to the child process.
 * When no Blender executable is reachable the result is `Unavailable` with
 * `code: 'ToolMissing'` and the CPU evaluation is still returned, labelled as
 * CPU evidence rather than as a native placement.
 */
export async function executeScatter(options = {}) {
  const startedAt = Date.now();
  if (typeof options.outputDirectory !== 'string' || !isAbsolute(options.outputDirectory)) {
    throw new TypeError('executeScatter needs an absolute outputDirectory');
  }
  const scene = options.scene?.surfaceNames === undefined ? validateSceneEnvironment(options.scene) : options.scene;
  const spec = validateScatterSpec(options.spec, { environment: scene });
  const plan = planScatter(spec);
  const planDigest = planDigestOf(plan);
  const cpuEvaluation = evaluateScatterCpu(spec, scene, { plan });
  const baselineBlendPath = typeof options.baselineBlendPath === 'string' && options.baselineBlendPath.length > 0
    ? options.baselineBlendPath
    : null;
  if (baselineBlendPath !== null && !isAbsolute(baselineBlendPath)) {
    throw new TypeError('executeScatter needs an absolute baselineBlendPath');
  }
  const surfaceEdits = normalizeSurfaceEdits(options.surfaceEdits, scene, baselineBlendPath !== null);

  const processEnvironment = options.processEnvironment ?? options.environment ?? process.env;
  const detection = options.blenderPath
    ? { statusType: 'Found', code: 'ToolFound', binaryPath: options.blenderPath, binaryName: null, sourceType: 'ExplicitPath', diagnostics: [] }
    : detectBlenderBinary({ environment: processEnvironment, binaryPath: options.blenderPath });

  const base = {
    specDigest: scatterSpecDigestOf(spec),
    planDigest,
    environmentDigest: environmentDigestOf(scene),
    plan,
    cpuEvaluation,
    cpuSummary: summarizeCpu(cpuEvaluation),
    densityReports: cpuEvaluation.densityReports,
  };

  if (detection.statusType !== 'Found') {
    return {
      ...base,
      statusType: 'Unavailable',
      code: 'ToolMissing',
      nativeExecuted: false,
      blenderDetection: detection,
      diagnostics: detection.diagnostics.length > 0
        ? detection.diagnostics
        : [diagnostic('ToolMissing', 'no Blender executable is available')],
      summary: null,
      readback: null,
      readbackSummary: null,
      verification: null,
      rejectionCounts: cpuEvaluation.rejectionCounts,
      rejectionDetailCounts: cpuEvaluation.rejectionDetailCounts,
      rejections: cpuEvaluation.regions.flatMap((region) => region.rejections),
      groundingEvidence: [],
      commands: [],
      processResults: [],
      durationMs: Date.now() - startedAt,
    };
  }

  const runner = options.runner ?? createNodeProcessRunner();
  const outputDirectory = options.outputDirectory;
  ensureDirectory(outputDirectory);
  const projectFileName = options.projectFileName ?? 'scatter.blend';
  const targetPath = join(outputDirectory, projectFileName);
  const requestPath = join(outputDirectory, REQUEST_FILE_NAME);
  const summaryPath = join(outputDirectory, SUMMARY_FILE_NAME);
  const readbackPath = join(outputDirectory, READBACK_FILE_NAME);

  const request = buildScatterRequest({
    spec,
    scene,
    plan,
    planDigest,
    targetPath,
    baselineBlendPath,
    surfaceEdits,
  });
  writeJsonFile(requestPath, request);
  rmSync(summaryPath, { force: true });
  rmSync(readbackPath, { force: true });

  const commands = [];
  const processResults = [];

  const scatterCommand = buildBlenderCommand({
    roleType: 'Build',
    blenderPath: detection.binaryPath,
    scriptPath: SCATTER_SCRIPT,
    arguments: [requestPath, summaryPath],
    workingDirectory: outputDirectory,
  });
  commands.push({ roleType: 'Build', executablePath: scatterCommand.executablePath, argv: [...scatterCommand.argv], shell: false });
  const scatterInvocation = await invoke(runner, scatterCommand, {
    workingDirectory: outputDirectory,
    processEnvironment,
    timeoutMs: options.timeoutMs ?? DEFAULT_SCATTER_TIMEOUT_MS,
    signal: options.signal ?? null,
  });
  processResults.push({ roleType: 'Build', ...scatterInvocation.result });

  let summary = null;
  let summaryError = null;
  if (existsSync(summaryPath)) {
    try {
      summary = readJsonFile(summaryPath);
    } catch (error) {
      summaryError = error instanceof Error ? error.message : String(error);
    }
  }
  const failureMarker = findMarker(scatterInvocation.result.stdout, SCATTER_FAILURE_MARKER);
  const failed = (code, message, extras = {}) => ({
    ...base,
    statusType: 'Failed',
    code,
    nativeExecuted: false,
    blenderDetection: detection,
    diagnostics: [diagnostic(code, message)],
    summary,
    readback: null,
    readbackSummary: null,
    verification: null,
    rejectionCounts: null,
    rejectionDetailCounts: null,
    rejections: null,
    groundingEvidence: null,
    commands,
    processResults,
    errorType: extras.errorType ?? code,
    summaryError,
    durationMs: Date.now() - startedAt,
  });

  if (scatterInvocation.result.cancelled) {
    return {
      ...failed('Cancelled', 'the scatter process was cancelled'),
      statusType: 'Cancelled',
      cancellationType: 'Cancelled',
    };
  }
  if (scatterInvocation.result.timedOut) {
    return failed(
      'ScatterTimeout',
      `the scatter process exceeded its ${String(options.timeoutMs ?? DEFAULT_SCATTER_TIMEOUT_MS)} ms budget`,
    );
  }
  if (scatterInvocation.result.exitCode !== 0 || summary === null || summary.statusType !== 'Built') {
    const errorType = summary?.errorType ?? failureMarker?.errorType ?? 'ScatterFailed';
    const message = summary?.diagnostics?.[0]?.message
      ?? `the scatter process exited ${String(scatterInvocation.result.exitCode)}: ${stderrTail(scatterInvocation.result.stderr)}`;
    return failed(errorType, message, { errorType });
  }

  const targetBytes = fileBytesOf(targetPath);
  const targetSha256 = await sha256File(targetPath);
  if (summary.targetSha256 !== targetSha256) {
    return failed('ScatterSummaryMismatch', 'the scatter summary reports a digest the saved project does not have');
  }
  if (summary.specDigest !== base.specDigest || summary.planDigest !== planDigest) {
    return failed('ScatterSummaryMismatch', 'the scatter summary reports a different specification or plan than the one submitted');
  }

  const readbackCommand = buildBlenderCommand({
    roleType: 'Readback',
    blenderPath: detection.binaryPath,
    scriptPath: READBACK_SCRIPT,
    blendPath: targetPath,
    arguments: [readbackPath],
  });
  commands.push({ roleType: 'Readback', executablePath: readbackCommand.executablePath, argv: [...readbackCommand.argv], shell: false });
  const readbackInvocation = await invoke(runner, readbackCommand, {
    workingDirectory: outputDirectory,
    processEnvironment,
    timeoutMs: options.readbackTimeoutMs ?? DEFAULT_READBACK_TIMEOUT_MS,
    signal: options.signal ?? null,
  });
  processResults.push({ roleType: 'Readback', ...readbackInvocation.result });

  let readback = null;
  let readbackError = null;
  if (existsSync(readbackPath)) {
    try {
      readback = readJsonFile(readbackPath);
    } catch (error) {
      readbackError = error instanceof Error ? error.message : String(error);
    }
  }
  const readbackFailed = (code, message) => ({
    ...base,
    statusType: 'Failed',
    code,
    nativeExecuted: true,
    blenderDetection: detection,
    diagnostics: [diagnostic(code, message)],
    summary,
    readback,
    readbackSummary: null,
    verification: null,
    rejectionCounts: null,
    rejectionDetailCounts: null,
    rejections: null,
    groundingEvidence: null,
    commands,
    processResults,
    targetPath,
    targetBytes,
    targetSha256,
    readbackPath,
    readbackError,
    durationMs: Date.now() - startedAt,
  });
  if (readbackInvocation.result.cancelled) {
    return { ...readbackFailed('Cancelled', 'the independent readback was cancelled'), statusType: 'Cancelled' };
  }
  if (readbackInvocation.result.timedOut) {
    return readbackFailed('ReadbackTimeout', 'the independent readback exceeded its time budget');
  }
  if (readback === null) {
    return readbackFailed(
      'ReadbackDocumentMissing',
      `the independent readback exited ${String(readbackInvocation.result.exitCode)} but wrote no document: ${stderrTail(readbackInvocation.result.stderr)}`,
    );
  }

  const verification = verifyScatterReadback({ spec, plan, summary, readback, targetSha256, targetPath });
  const { counts, details } = aggregateCounts(summary.regions);
  const regions = summary.regions ?? [];
  const verified = verification.statusType === 'Verified';
  const unmet = verification.unmetDensityRegionIds.length > 0;
  const exceeded = verification.exceededDensityRegionIds.length > 0;
  const statusType = !verified ? 'Failed' : unmet || exceeded ? 'Incomplete' : 'Produced';
  const code = !verified
    ? 'ScatterVerificationFailed'
    : unmet ? 'DensityTargetUnmet' : exceeded ? 'DensityTargetExceeded' : 'Verified';
  const diagnostics = [];
  if (!verified) {
    for (const check of verification.checks.filter((entry) => entry.statusType === 'Failed' && (entry.severityType ?? 'Error') === 'Error')) {
      diagnostics.push(diagnostic(check.code, `${check.subject}: ${check.message}`));
    }
  }
  for (const entry of readback.lossReport?.entries ?? []) {
    diagnostics.push(diagnostic(entry.code, `${entry.subject}: ${entry.message}`));
  }
  for (const region of regions) {
    if (region.densityReport.statusType === 'Unmet') {
      diagnostics.push(diagnostic(
        'DensityTargetUnmet',
        `region ${region.regionId} placed ${region.densityReport.placedCount} instance(s), ${region.densityReport.shortfall} short of the ${region.densityReport.requiredCount} required; the shortfall is reported instead of being filled`,
      ));
    }
    if (region.densityReport.statusType === 'Exceeded') {
      diagnostics.push(diagnostic(
        'DensityTargetExceeded',
        `region ${region.regionId} placed ${region.densityReport.placedCount} instance(s), ${region.densityReport.exceededBy} above the declared maximum ${region.densityReport.maximumCount}; the over-shoot is reported instead of silently thinning the placement`,
      ));
    }
  }

  return {
    ...base,
    statusType,
    code,
    nativeExecuted: true,
    blenderDetection: detection,
    diagnostics,
    summary,
    readback,
    readbackSummary: summarizeReadback(readback),
    verification,
    rejectionCounts: counts,
    rejectionDetailCounts: details,
    rejections: rejectionEvidenceOf(regions),
    groundingEvidence: groundingEvidenceOf(regions),
    instances: readback.instances ?? [],
    commands,
    processResults,
    targetPath,
    targetBytes,
    targetSha256,
    readbackPath,
    requestPath,
    summaryPath,
    durationMs: Date.now() - startedAt,
  };
}

export {
  REJECTION_CODES,
  REJECTION_CODE_LIST,
  REJECTION_DETAIL_TYPES,
  SCATTER_ALGO_VERSION,
  SCATTER_ATTRIBUTE_IDS,
  SCATTER_ATTRIBUTE_LIST,
  SCATTER_FORWARD_AXIS,
  SCATTER_SCHEMA_ID,
  SCATTER_SPEC_VERSION,
  SCATTER_UP_AXIS,
  SPATIAL_KERNEL_VERSION,
  PLANNER_VERSION,
  ScatterValidationError,
  candidateInstanceId,
  diffRegionSummaries,
  environmentDigestOf,
  evaluateScatterCpu,
  planDigestOf,
  planScatter,
  scatterSpecDigestOf,
  summarizeRegionTransforms,
  validateSceneEnvironment,
  validateScatterSpec,
  RANDOM_ALGO_VERSION,
};
