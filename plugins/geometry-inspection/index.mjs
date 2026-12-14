// Public surface of the merged-geometry inspection plugin (work order C15).
//
// Two entry points, one contract:
//
//   inspectMergedGeometry(document)     pure triangles in, verdict out. No process, no
//                                       filesystem, no assumed directory layout;
//   inspectBlenderAssembly(options)     the same document plus an assembled `.blend`, read
//                                       by an independent Blender process that is started
//                                       with `--background --factory-startup
//                                       --disable-autoexec`, and re-derived in Node from the
//                                       triangles that process extracted. The two answers
//                                       are compared, because one process reporting its own
//                                       success is not evidence.
//
// The Blender executable is discovered from the environment at run time (`MAHO_BLENDER_BIN`,
// then `MAHO_BLENDER_DIR`, then `PATH`). No installation path is ever written down: when no
// executable is reachable the entry point answers `Unavailable` / `ToolMissing` and starts no
// process, which is a result, not a skip.
//
// This plugin imports its own modules and Node built-ins only. In particular it does not
// import the Blender plugin: the inspection must be able to run against a project produced
// by any producer, and a cross-plugin import would make the checker share code with the
// thing it is checking.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

import {
  COLLISION_CLASS_TYPES,
  FINDING_CODE_TYPES,
  INSPECTION_SCHEMA_VERSION,
  INSPECTION_VERDICT_TYPES,
  InspectionValidationError,
  LENGTH_UNIT_TYPES,
  METERS_PER_LENGTH_UNIT,
  createPresenter,
  validateInspectionDocument,
} from './schema.mjs';
import { INSPECTION_CORE_VERSION, InspectionError, inspectDocument } from './spatial_kernel.mjs';

export {
  COLLISION_CLASS_TYPES,
  FINDING_CODE_TYPES,
  INSPECTION_SCHEMA_VERSION,
  INSPECTION_VERDICT_TYPES,
  InspectionValidationError,
  LENGTH_UNIT_TYPES,
  METERS_PER_LENGTH_UNIT,
  createPresenter,
  validateInspectionDocument,
};
export { INSPECTION_CORE_VERSION, InspectionError, inspectDocument };

export const INSPECTION_SCRIPT_NAME = 'extract_and_inspect.py';
export const INSPECTION_SCRIPT_PATH = join(import.meta.dirname, 'scripts', INSPECTION_SCRIPT_NAME);
export const INSPECTION_DONE_MARKER = 'MAHO_INSPECT_DONE';
export const INSPECTION_FAILURE_MARKER = 'MAHO_INSPECT_FAILURE';
export const DEFAULT_INSPECTION_TIMEOUT_MS = 300000;
export const BLENDER_ENVIRONMENT_KEYS = Object.freeze(['MAHO_BLENDER_BIN', 'MAHO_BLENDER_DIR']);
export const CROSS_CHECK_TOLERANCE_METERS = 1e-6;

const BLENDER_BINARY_NAMES = process.platform === 'win32' ? ['blender.exe'] : ['blender'];

function isReadableFile(candidate) {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function binaryInside(directory) {
  for (const name of BLENDER_BINARY_NAMES) {
    const candidate = join(directory, name);
    if (isReadableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Locate a Blender executable, in the documented order.
 *
 * An explicit blenderPath is authoritative. Only unbound callers use environment discovery.
 * A missing executable is reported with its code so the
 * caller can decide to run the pure geometry half instead of pretending to have checked a
 * project.
 */
export function detectInspectionBlender(options = {}) {
  const environment = options.environment ?? process.env;
  const pinned = options.blenderPath !== undefined;
  const explicit = pinned ? options.blenderPath : environment.MAHO_BLENDER_BIN;
  if (pinned || (typeof explicit === 'string' && explicit.length > 0)) {
    const sourceType = pinned ? 'Explicit' : 'MAHO_BLENDER_BIN';
    if (typeof explicit === 'string' && explicit.length > 0 && isReadableFile(explicit)) {
      return { statusType: 'Found', binaryPath: resolve(explicit), sourceType, code: null, diagnostics: [] };
    }
    return {
      statusType: 'Missing',
      binaryPath: null,
      sourceType,
      code: 'ToolMissing',
      diagnostics: [{ code: 'ToolMissing', message: pinned
        ? 'the supplied blenderPath is not a readable file'
        : 'MAHO_BLENDER_BIN names a file that does not exist' }],
    };
  }
  const directory = environment.MAHO_BLENDER_DIR;
  if (typeof directory === 'string' && directory.length > 0) {
    const direct = binaryInside(directory);
    if (direct !== null) {
      return { statusType: 'Found', binaryPath: direct, sourceType: 'MAHO_BLENDER_DIR', code: null, diagnostics: [] };
    }
    // A directory that contains a single versioned installation is the shape a version
    // manager leaves behind; only the immediate children are tried, and only one level deep.
    let children = [];
    try {
      children = readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch {
      children = [];
    }
    for (const child of children) {
      const candidate = binaryInside(join(directory, child));
      if (candidate !== null) {
        return { statusType: 'Found', binaryPath: candidate, sourceType: 'MAHO_BLENDER_DIR', code: null, diagnostics: [] };
      }
    }
    return {
      statusType: 'Missing',
      binaryPath: null,
      sourceType: 'MAHO_BLENDER_DIR',
      code: 'ToolMissing',
      diagnostics: [{ code: 'ToolMissing', message: 'MAHO_BLENDER_DIR contains no Blender executable' }],
    };
  }
  const pathValue = environment.PATH ?? '';
  for (const entry of pathValue.split(delimiter)) {
    if (entry.length === 0) continue;
    const candidate = binaryInside(entry);
    if (candidate !== null) {
      return { statusType: 'Found', binaryPath: candidate, sourceType: 'PATH', code: null, diagnostics: [] };
    }
  }
  return {
    statusType: 'Missing',
    binaryPath: null,
    sourceType: 'None',
    code: 'ToolMissing',
    diagnostics: [
      {
        code: 'ToolMissing',
        message: 'No Blender executable was found through MAHO_BLENDER_BIN, MAHO_BLENDER_DIR or PATH',
      },
    ],
  };
}

/**
 * The exact command line used for an inspection process.
 *
 * `--factory-startup` keeps a user profile out of the measurement, `--disable-autoexec`
 * keeps a project from executing code, `--python-exit-code` turns a Python exception into a
 * non zero exit status instead of a zero exit with a partial file, and the project path is
 * placed before `--python` so Blender opens it and then runs the script against it.
 */
export function buildInspectionCommand(options) {
  return {
    argv: [
      '--background',
      '--factory-startup',
      '--disable-autoexec',
      '--python-exit-code',
      '3',
      options.blendPath,
      '--python',
      options.scriptPath,
      '--',
      '--inspection',
      options.inspectionPath,
      '--output',
      options.outputPath,
    ],
    shell: false,
  };
}

function sha256OfFile(filePath) {
  return `sha256:${createHash('sha256').update(readFileSync(filePath)).digest('hex')}`;
}

function parseMarker(stdout, marker) {
  if (typeof stdout !== 'string') return null;
  const line = stdout
    .split('\n')
    .map((entry) => entry.trim())
    .filter((entry) => entry.startsWith(`${marker} `))
    .pop();
  if (line === undefined) return null;
  try {
    return JSON.parse(line.slice(marker.length + 1));
  } catch {
    return null;
  }
}

function compareCounts(blenderCounts, nodeCounts, differences) {
  const keys = [
    'routeCount',
    'interfaceCount',
    'sampleCount',
    'slabCount',
    'interfaceSampleCount',
    'centerlineHits',
    'volumeIntrusionHits',
    'supportGapHits',
    'seamDefectHits',
    'unclassifiedObjectCount',
  ];
  for (const key of keys) {
    if (blenderCounts?.[key] !== nodeCounts?.[key]) {
      differences.push({
        code: 'CountMismatch',
        field: key,
        blender: blenderCounts?.[key] ?? null,
        node: nodeCounts?.[key] ?? null,
      });
    }
  }
}

function hitSignature(hit) {
  return [
    hit.objectId,
    hit.routeId ?? '',
    hit.arcLength?.meters ?? 0,
    hit.penetrationDepth?.meters ?? 0,
  ];
}

function compareVolumeHits(blenderHits, nodeHits, differences) {
  if (blenderHits.length !== nodeHits.length) {
    differences.push({ code: 'VolumeHitCountMismatch', blender: blenderHits.length, node: nodeHits.length });
  }
  const blenderSorted = [...blenderHits].map(hitSignature).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const nodeSorted = [...nodeHits].map(hitSignature).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const limit = Math.min(blenderSorted.length, nodeSorted.length);
  for (let index = 0; index < limit; index += 1) {
    const [leftObject, leftRoute, leftArc, leftDepth] = blenderSorted[index];
    const [rightObject, rightRoute, rightArc, rightDepth] = nodeSorted[index];
    if (leftObject !== rightObject || leftRoute !== rightRoute) {
      differences.push({ code: 'VolumeHitSubjectMismatch', index, blender: [leftObject, leftRoute], node: [rightObject, rightRoute] });
      continue;
    }
    if (Math.abs(leftArc - rightArc) > CROSS_CHECK_TOLERANCE_METERS) {
      differences.push({ code: 'VolumeHitArcMismatch', index, objectId: leftObject, blender: leftArc, node: rightArc });
    }
    if (Math.abs(leftDepth - rightDepth) > CROSS_CHECK_TOLERANCE_METERS) {
      differences.push({ code: 'VolumeHitDepthMismatch', index, objectId: leftObject, blender: leftDepth, node: rightDepth });
    }
  }
}

/**
 * Compare the Blender answer with the Node re-derivation. Agreement is per subject and per
 * measured value, not a summary flag: a checker that compared its own digests would prove
 * nothing.
 */
export function compareInspectionAnswers(blenderResult, nodeResult) {
  const differences = [];
  if (blenderResult.verdictType !== nodeResult.verdictType) {
    differences.push({ code: 'VerdictMismatch', blender: blenderResult.verdictType, node: nodeResult.verdictType });
  }
  compareCounts(blenderResult.counts, nodeResult.counts, differences);
  compareVolumeHits(
    blenderResult.fullVolumeIntersection?.hits ?? [],
    nodeResult.fullVolumeIntersection?.hits ?? [],
    differences,
  );
  const blenderCenterlineObjects = (blenderResult.centerlineSampling?.hits ?? []).map((hit) => hit.objectId).sort();
  const nodeCenterlineObjects = (nodeResult.centerlineSampling?.hits ?? []).map((hit) => hit.objectId).sort();
  if (blenderCenterlineObjects.join('\u0000') !== nodeCenterlineObjects.join('\u0000')) {
    differences.push({
      code: 'CenterlineHitMismatch',
      blender: blenderCenterlineObjects,
      node: nodeCenterlineObjects,
    });
  }
  const blenderFindings = (blenderResult.findings ?? [])
    .map((finding) => `${finding.codeType}:${finding.detailType}:${finding.objectId ?? ''}:${finding.routeId ?? ''}:${finding.interfaceId ?? ''}`)
    .sort();
  const nodeFindings = (nodeResult.findings ?? [])
    .map((finding) => `${finding.codeType}:${finding.detailType}:${finding.objectId ?? ''}:${finding.routeId ?? ''}:${finding.interfaceId ?? ''}`)
    .sort();
  if (blenderFindings.join('\u0000') !== nodeFindings.join('\u0000')) {
    differences.push({ code: 'FindingMismatch', blender: blenderFindings, node: nodeFindings });
  }
  return {
    statusType: differences.length === 0 ? 'Agreed' : 'Disagreed',
    differences,
    tolerance: { unitType: 'meter', value: CROSS_CHECK_TOLERANCE_METERS, meters: CROSS_CHECK_TOLERANCE_METERS },
  };
}

/**
 * Inspect a triangle set that the caller already holds. This is the cross unit entry point:
 * the same physical scene in metres and in centimetres produces the same metre answer.
 */
export function inspectMergedGeometry(document, options = {}) {
  const normalized = validateInspectionDocument(document, { requireObjects: options.requireObjects !== false });
  const presenter = createPresenter(normalized.unit);
  return inspectDocument(normalized, presenter);
}

/**
 * Inspect an assembled `.blend` through an independent Blender process and re-derive the
 * same answer in Node.
 *
 * Returns `statusType: 'Unavailable'` when no Blender is reachable, `'Failed'` when the
 * process or the project could not be read, and `'Inspected'` otherwise. The Node
 * re-derivation is returned too, and `crossCheck` says whether the two agreed.
 */
export async function inspectBlenderAssembly(options = {}) {
  const blendPath = options.blendPath;
  if (typeof blendPath !== 'string' || blendPath.length === 0) {
    throw new InspectionValidationError('InspectionSchema', 'blendPath', 'must be a non empty string');
  }
  const absoluteBlendPath = resolve(blendPath);
  if (!isAbsolute(absoluteBlendPath) || !isReadableFile(absoluteBlendPath)) {
    throw new InspectionValidationError('InspectionSchema', 'blendPath', 'must name a readable project file');
  }
  const inspectionDocument = options.inspection;
  if (inspectionDocument === undefined || inspectionDocument === null) {
    throw new InspectionValidationError('InspectionSchema', 'inspection', 'is required');
  }
  const normalized = validateInspectionDocument(inspectionDocument, { requireObjects: false });
  if (normalized.objects !== null && normalized.objects.length > 0) {
    throw new InspectionValidationError(
      'InspectionObjectsNotAllowed',
      'inspection.objects',
      'a project inspection reads its triangles from the project; declaring them here would let the document disagree with the file',
    );
  }

  const detection = detectInspectionBlender(options);
  if (detection.statusType !== 'Found') {
    return {
      statusType: 'Unavailable',
      code: 'ToolMissing',
      inspectionId: normalized.inspectionId,
      blendPath: absoluteBlendPath,
      blender: { binaryPath: null, sourceType: detection.sourceType, version: null },
      commands: [],
      extraction: null,
      blenderResult: null,
      verification: null,
      crossCheck: { statusType: 'NotRun', differences: [], tolerance: null },
      verdictType: null,
      diagnostics: detection.diagnostics,
    };
  }
  const binaryPath = detection.binaryPath;
  const scriptPath = options.scriptPath ?? INSPECTION_SCRIPT_PATH;
  if (!isReadableFile(scriptPath)) {
    throw new InspectionValidationError('InspectionScriptMissing', 'scriptPath', 'the extraction script is not readable');
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_INSPECTION_TIMEOUT_MS;
  const workingDirectory = mkdtempSync(join(tmpdir(), 'maho-c15-inspection-'));
  const inspectionPath = join(workingDirectory, 'inspection.json');
  const outputPath = join(workingDirectory, 'inspection-result.json');
  writeFileSync(inspectionPath, `${JSON.stringify(inspectionDocument, null, 2)}\n`, 'utf8');
  const command = buildInspectionCommand({ blendPath: absoluteBlendPath, scriptPath, inspectionPath, outputPath });

  try {
    const spawnResult = spawnSync(binaryPath, command.argv, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
      env: options.environment === undefined ? process.env : { ...process.env, ...options.environment },
    });
    const stdout = spawnResult.stdout ?? '';
    const stderr = spawnResult.stderr ?? '';
    const commandRecord = {
      roleType: 'Inspect',
      binaryPath,
      argv: command.argv,
      shell: false,
      exitCode: typeof spawnResult.status === 'number' ? spawnResult.status : null,
      signal: spawnResult.signal ?? null,
    };
    const failure = parseMarker(stdout, INSPECTION_FAILURE_MARKER);
    if (spawnResult.error !== undefined && spawnResult.error !== null) {
      return {
        statusType: 'Failed',
        code: 'InspectProcessFailed',
        inspectionId: normalized.inspectionId,
        blendPath: absoluteBlendPath,
        blender: { binaryPath, sourceType: detection.sourceType, version: null },
        commands: [commandRecord],
        extraction: null,
        blenderResult: null,
        verification: null,
        crossCheck: { statusType: 'NotRun', differences: [], tolerance: null },
        verdictType: null,
        diagnostics: [{ code: 'InspectProcessFailed', message: spawnResult.error.message }],
      };
    }
    if (spawnResult.status !== 0 || !existsSync(outputPath)) {
      return {
        statusType: 'Failed',
        code: failure === null ? 'InspectCrashed' : failure.failureType ?? 'InspectCrashed',
        inspectionId: normalized.inspectionId,
        blendPath: absoluteBlendPath,
        blender: { binaryPath, sourceType: detection.sourceType, version: null },
        commands: [commandRecord],
        extraction: null,
        blenderResult: null,
        verification: null,
        crossCheck: { statusType: 'NotRun', differences: [], tolerance: null },
        verdictType: null,
        diagnostics: [
          {
            code: failure === null ? 'InspectCrashed' : failure.failureType ?? 'InspectCrashed',
            message: failure?.message ?? stderr.trim().slice(-2000) ?? 'the inspection process left no result',
          },
        ],
      };
    }
    let blenderResult;
    try {
      blenderResult = JSON.parse(readFileSync(outputPath, 'utf8'));
    } catch (error) {
      return {
        statusType: 'Failed',
        code: 'InspectResultUnreadable',
        inspectionId: normalized.inspectionId,
        blendPath: absoluteBlendPath,
        blender: { binaryPath, sourceType: detection.sourceType, version: null },
        commands: [commandRecord],
        extraction: null,
        blenderResult: null,
        verification: null,
        crossCheck: { statusType: 'NotRun', differences: [], tolerance: null },
        verdictType: null,
        diagnostics: [{ code: 'InspectResultUnreadable', message: error.message }],
      };
    }
    if (blenderResult.statusType !== 'Inspected' || !Array.isArray(blenderResult.extraction?.objects)) {
      return {
        statusType: 'Failed',
        code: blenderResult.code ?? 'InspectResultUnreadable',
        inspectionId: normalized.inspectionId,
        blendPath: absoluteBlendPath,
        blender: { binaryPath, sourceType: detection.sourceType, version: blenderResult.blenderVersion ?? null },
        commands: [commandRecord],
        extraction: null,
        blenderResult: null,
        verification: null,
        crossCheck: { statusType: 'NotRun', differences: [], tolerance: null },
        verdictType: null,
        diagnostics: blenderResult.diagnostics ?? [{ code: 'InspectResultUnreadable', message: 'the inspection result is not an inspection' }],
      };
    }

    // The Node side re-derives the answer from the triangles the Blender process extracted.
    // It has to receive the same document and the same unit statement, which is also a
    // second check that the project's unit settings really are the declared ones.
    const extraction = blenderResult.extraction;
    if (
      extraction.unitSystem !== normalized.unit.unitSystem ||
      Math.abs(extraction.scaleLength - normalized.unit.scaleLength) > 1e-9 * Math.max(1, normalized.unit.scaleLength)
    ) {
      return {
        statusType: 'Failed',
        code: 'UnitContractMismatch',
        inspectionId: normalized.inspectionId,
        blendPath: absoluteBlendPath,
        blender: { binaryPath, sourceType: detection.sourceType, version: blenderResult.blenderVersion ?? null },
        commands: [commandRecord],
        extraction,
        blenderResult,
        verification: null,
        crossCheck: { statusType: 'NotRun', differences: [], tolerance: null },
        verdictType: null,
        diagnostics: [
          {
            code: 'UnitContractMismatch',
            message: `the project declares ${extraction.unitSystem} / ${extraction.scaleLength}, the document declares ${normalized.unit.unitSystem} / ${normalized.unit.scaleLength}`,
          },
        ],
      };
    }
    const nodeResult = inspectMergedGeometry(
      { ...inspectionDocument, objects: extraction.objects },
      { requireObjects: true },
    );
    const crossCheck = compareInspectionAnswers(blenderResult, nodeResult);
    const diagnostics = [];
    if (crossCheck.statusType === 'Disagreed') {
      diagnostics.push({
        code: 'CrossCheckDisagreed',
        message: 'the Blender inspection and the Node re-derivation disagree; the verdict is therefore not trusted',
      });
    }
    return {
      statusType: 'Inspected',
      code: null,
      inspectionId: normalized.inspectionId,
      blendPath: absoluteBlendPath,
      blendSha256: sha256OfFile(absoluteBlendPath),
      blender: {
        binaryPath,
        sourceType: detection.sourceType,
        version: blenderResult.blenderVersion ?? null,
        extraction: {
          meshObjectCount: extraction.meshObjectCount,
          triangleCount: extraction.triangleCount,
          instanceCount: extraction.instanceCount,
          nonGeometricObjects: extraction.nonGeometricObjects,
          stableIds: extraction.stableIds,
        },
      },
      commands: [commandRecord],
      extraction,
      blenderResult,
      verification: nodeResult,
      crossCheck,
      verdictType: crossCheck.statusType === 'Agreed' ? nodeResult.verdictType : 'Indeterminate',
      diagnostics,
    };
  } finally {
    if (options.keepWorkspace !== true) {
      rmSync(workingDirectory, { recursive: true, force: true });
    }
  }
}
