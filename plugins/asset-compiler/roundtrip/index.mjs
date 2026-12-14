// C21 鈥?delivery roundtrip audit: the public surface of this plugin directory.
//
// One question, four stages, one honest answer:
//
//   "the source was approved; what did the delivery actually cost, and whose stage
//    was it?"
//
// The three entry points are:
//
//   readbackExportedGlb     decode a real export in a *separate process* and hand back
//                           an `ExportReadback` stage snapshot 鈥?the audit never trusts
//                           its own in-process opinion of the delivered file
//   checkTargetCapabilities the capability gate: a target that lacks a required
//                           presentation effect suspends the delivery instead of
//                           silently rendering an approximation
//   auditDeliveryRoundtrip  normalize the stages, gate, compare adjacent executed
//                           stages, attribute the loss, and keep every stage that was
//                           never executed as `NotExecutedUnknown`
//
// The two rules this module exists to enforce, in the words they are enforced in:
//
//   * a stage that was not executed has no values, and nothing may be concluded from
//     it. `missingStages` names it, `stageStatusType` says `NotExecutedUnknown`, and
//     `rendererBlameForbidden` is true 鈥?live rendering is never accused of a
//     difference that a loader stage could explain;
//   * a project that only ever accepted its source is reported as exactly that. The
//     export, load and observation stages stay `NotExecutedUnknown`, the audit says
//     `SourceOnlyAccepted`, and no error is manufactured to demand a runtime nobody
//     promised.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';

import {
  buildNodeReadbackCommand,
  createNodeProcessRunner,
  findMarker,
  normalizeProcessResult,
} from '../bindings/process_port.mjs';
import {
  checkTargetCapabilities,
  normalizeRequiredEffects,
} from './capability_gate.mjs';
import { diffDeliveryStages } from './diff_engine.mjs';
import { checkObservationIntegrity, warningsForMissingStages } from './diff_engine.mjs';
import {
  DECLARABLE_ONLY_EFFECT_TYPES,
  STAGE_SNAPSHOT_VERSION,
  STAGE_STATUS_TYPES,
  STAGE_TYPES,
  deriveEffectTypes,
  normalizeStageSnapshot,
  notExecutedStage,
  stageSnapshotDigest,
  DIFF_CODE_TYPES,
  PROJECT_SCOPE_TYPES,
} from './stage_snapshot.mjs';

export { checkTargetCapabilities } from './capability_gate.mjs';
export { diffDeliveryStages, diffStagePair } from './diff_engine.mjs';

const READBACK_MARKER = 'C21_EXPORT_READBACK';
const READBACK_JOB_VERSION = 1;
const AUDIT_VERSION = 1;

export const AUDIT_STATUS_TYPES = Object.freeze([
  'Verified',
  'VerifiedWithWarnings',
  'LossAttributed',
  'SourceOnlyAccepted',
  'SuspendedMissingTargetCapability',
  'RejectedSourceFrameMasqueradingAsRuntime',
  'RejectedRuntimeObservationUnbound',
  'IncompleteDelivery',
  'Rejected',
]);

export const AUDIT_CODE_TYPES = Object.freeze({
  sourceSnapshotMissing: 'SourceSnapshotMissing',
  sourceSnapshotRejected: 'SourceSnapshotRejected',
  sourceNotApproved: 'SourceNotApproved',
  requiredEffectNotDeclared: 'RequiredEffectNotDeclared',
  targetCapabilitiesMissing: 'TargetCapabilitiesMissing',
  projectScopeConflict: 'ProjectScopeConflict',
  exportReadbackFailed: 'ExportReadbackFailed',
  exportReadbackNotExecuted: 'ExportReadbackNotExecuted',
  exportReadbackReportMissing: 'ExportReadbackReportMissing',
  runtimeStageRejected: 'RuntimeStageRejected',
  glbMissing: 'GlbMissing',
  optionRejected: 'OptionRejected',
});

export class DeliveryAuditError extends TypeError {
  constructor(codeType, message) {
    super(message);
    this.name = 'DeliveryAuditError';
    this.codeType = codeType;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function diagnostic(codeType, message, severityType = 'Error', detail = null) {
  return { codeType, severityType, message, detail };
}

function stageEvidence(snapshot) {
  return {
    stageType: snapshot.stageType,
    stageStatusType: snapshot.stageStatusType,
    missingReasonType: snapshot.missingReasonType ?? null,
    authorityType: snapshot.authorityType,
    stageDigest: snapshot.stageStatusType === 'Executed' ? stageSnapshotDigest(snapshot) : null,
    revisionId: snapshot.revisionId ?? null,
    nodeCount: snapshot.hierarchy.length,
    triangleCount: snapshot.geometry.triangleCount ?? null,
    geometryCompareModeType: snapshot.geometry.compareModeType,
    materialSlotCount: snapshot.materials.length,
    frameCount: snapshot.frames.length,
    effectTypes: snapshot.effectTypes,
  };
}

// ---------------------------------------------------------------------------------------------
// readbackExportedGlb
// ---------------------------------------------------------------------------------------------

/**
 * Decode a real exported container in a separate process.
 *
 * The process is given the file path and the *transport conventions the export step
 * declared* (unit, axes). It is never given the source snapshot, so it cannot agree
 * with it by construction. What it returns is an `ExportReadback` stage snapshot, or a
 * structured failure 鈥?never an empty success.
 */
export async function readbackExportedGlb(options = {}) {
  if (!isPlainObject(options)) {
    throw new DeliveryAuditError('Options', 'readbackExportedGlb expects an options object');
  }
  if (typeof options.glbPath !== 'string' || options.glbPath.length === 0) {
    throw new DeliveryAuditError('OptionGlbPath', 'readbackExportedGlb requires glbPath');
  }
  const glbPath = resolve(options.glbPath);
  const base = {
    statusType: 'Failed',
    codeType: null,
    stage: null,
    report: null,
    process: null,
    geometryCompareModeType: null,
    diagnostics: [],
  };
  if (!existsSync(glbPath)) {
    base.codeType = AUDIT_CODE_TYPES.glbMissing;
    base.diagnostics.push(
      diagnostic(AUDIT_CODE_TYPES.glbMissing, `the exported container does not exist (${basename(glbPath)})`, 'Error', {
        fileName: basename(glbPath),
      }),
    );
    return base;
  }

  let temporaryDirectory = null;
  const workDirectory = typeof options.workDirectory === 'string' && options.workDirectory.length > 0
    ? resolve(options.workDirectory)
    : (temporaryDirectory = mkdtempSync(join(tmpdir(), 'maho c21 readback ')));

  try {
    const jobPath = join(workDirectory, 'export-readback-job.json');
    const reportPath = join(workDirectory, 'export-readback-report.json');
    writeFileSync(
      jobPath,
      `${JSON.stringify(
        {
          jobVersion: READBACK_JOB_VERSION,
          glbPath,
          reportPath,
          exportProfile: options.exportProfile ?? null,
          includeDecodedGeometry: options.includeDecodedGeometry !== false,
          maximumDecodedCorners: options.maximumDecodedCorners,
        },
        null,
        2,
      )}\n`,
    );

    const nodeExecutable = options.nodeExecutable ?? process.execPath;
    if (typeof nodeExecutable !== 'string' || !isAbsolute(nodeExecutable)) {
      throw new DeliveryAuditError('OptionNodeExecutable', 'readback.nodeExecutable must be an absolute path');
    }
    const command = buildNodeReadbackCommand({
      executablePath: nodeExecutable,
      scriptPath: options.scriptPath ?? join(import.meta.dirname, 'scripts', 'readback_exported_glb.mjs'),
      jobPath,
    });
    const runner = options.processRunner ?? createNodeProcessRunner({ timeoutMs: options.timeoutMs ?? 300000 });
    const result = normalizeProcessResult(
      await runner({
        roleType: command.roleType,
        executablePath: command.executablePath,
        argv: [...command.argv],
        cwd: options.workingDirectory ?? undefined,
        environment: options.environment ?? undefined,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      }),
      { roleType: command.roleType },
    );
    const marker = findMarker(result.stdout, READBACK_MARKER);
    base.process = {
      roleType: command.roleType,
      executableName: basename(command.executablePath),
      argumentCount: command.argv.length,
      shell: command.shell,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      marker,
      stderrTail: result.stderr.length > 2000 ? result.stderr.slice(-2000) : result.stderr,
    };
    if (result.spawnErrorCode !== null && result.spawnErrorCode !== undefined) {
      base.codeType = AUDIT_CODE_TYPES.exportReadbackFailed;
      base.diagnostics.push(
        diagnostic(
          AUDIT_CODE_TYPES.exportReadbackFailed,
          `the independent readback process could not be started (${result.spawnErrorCode})`,
          'Error',
          { spawnErrorCode: result.spawnErrorCode },
        ),
      );
      return base;
    }

    let report = null;
    try {
      report = JSON.parse(readFileSync(reportPath, 'utf8'));
    } catch {
      report = null;
    }
    base.report = report;
    if (report === null) {
      base.codeType = AUDIT_CODE_TYPES.exportReadbackReportMissing;
      base.diagnostics.push(
        diagnostic(
          AUDIT_CODE_TYPES.exportReadbackReportMissing,
          'the independent readback process wrote no report; the export readback is unknown, not clean',
          'Error',
          { exitCode: result.exitCode, stderrTail: base.process.stderrTail },
        ),
      );
      return base;
    }
    for (const entry of report.diagnostics ?? []) base.diagnostics.push(entry);
    if (report.statusType !== 'Observed' || result.exitCode !== 0) {
      base.codeType = AUDIT_CODE_TYPES.exportReadbackFailed;
      base.diagnostics.push(
        diagnostic(
          AUDIT_CODE_TYPES.exportReadbackFailed,
          `the independent readback process reported ${report.statusType} (exit ${result.exitCode})`,
          'Error',
          {
            exitCode: result.exitCode,
            diagnosticCodeTypes: (report.diagnostics ?? []).map((entry) => entry.codeType),
          },
        ),
      );
      return base;
    }

    const normalized = normalizeStageSnapshot(report.stageSnapshot, { expectedStageType: 'ExportReadback' });
    if (normalized.statusType !== 'Ok') {
      base.statusType = 'Rejected';
      base.codeType = AUDIT_CODE_TYPES.exportReadbackFailed;
      base.diagnostics.push(...normalized.diagnostics);
      return base;
    }
    base.statusType = 'Observed';
    base.stage = normalized.value;
    base.geometryCompareModeType = normalized.value.geometry.compareModeType;
    return base;
  } finally {
    if (temporaryDirectory !== null) rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Source self-check
// ---------------------------------------------------------------------------------------------

/**
 * Check the approved source on its own terms, before any comparison exists.
 *
 * This is what "source only" can honestly mean: the source is approved, it names its
 * unit and axes, it carries content, and every effect it declares as required is
 * actually backed by something it declared.
 */
function checkSourceSnapshot(source, requiredEffects) {
  const diagnostics = [];
  if (source.approval === null || source.approval.approvalType !== 'Approved') {
    diagnostics.push(
      diagnostic(
        AUDIT_CODE_TYPES.sourceNotApproved,
        'the source snapshot carries no Approved record; an unapproved source cannot be audited or delivered',
        'Error',
        { approvalType: source.approval === null ? null : source.approval.approvalType },
      ),
    );
  }
  if (source.hierarchy.length === 0) {
    diagnostics.push(
      diagnostic('SourceContentMissing', 'the source snapshot names no node; there is nothing to accept', 'Error'),
    );
  }
  const impliedEffectTypes = deriveEffectTypes(source.materials, { declaredEffectTypes: source.effectTypes });
  const undeclared = [];
  for (const entry of requiredEffects) {
    if (!entry.required) continue;
    if (!impliedEffectTypes.includes(entry.effectType)) undeclared.push(entry.effectType);
  }
  if (undeclared.length > 0) {
    const declarableOnly = undeclared.filter((effectType) => DECLARABLE_ONLY_EFFECT_TYPES.includes(effectType));
    diagnostics.push(
      diagnostic(
        AUDIT_CODE_TYPES.requiredEffectNotDeclared,
        `the source requires ${undeclared.join(', ')} but neither its materials nor its effect declarations back it` +
          (declarableOnly.length > 0
            ? ` (${declarableOnly.join(', ')} cannot be expressed by a material and must appear in effectTypes)`
            : ''),
        'Error',
        { requiredEffectTypes: undeclared, impliedEffectTypes },
      ),
    );
  }
  return {
    statusType: diagnostics.some((entry) => entry.severityType === 'Error') ? 'Failed' : 'Passed',
    diagnostics,
    impliedEffectTypes,
    requiredEffectTypes: requiredEffects.filter((entry) => entry.required).map((entry) => entry.effectType),
    sourceRevisionId: source.revisionId,
    note:
      diagnostics.length === 0
        ? 'the approved source names its unit, axes, content and required effects; it can be accepted on its own'
        : 'the source snapshot does not describe an approvable asset',
  };
}

// ---------------------------------------------------------------------------------------------
// auditDeliveryRoundtrip
// ---------------------------------------------------------------------------------------------

function emptyAttribution(rendererBlameForbidden, note) {
  return {
    attributionType: null,
    blamedStageType: null,
    pairType: null,
    basisType: 'NoDivergence',
    rendererBlameForbidden,
    candidateAttributionTypes: [],
    note,
  };
}

function assemble(options) {
  const statuses = [];
  for (const stageType of STAGE_TYPES) {
    const snapshot = options.stages[stageType] ?? notExecutedStage(stageType);
    statuses.push(stageEvidence(snapshot));
  }
  const missingStages = STAGE_TYPES.filter((stageType) => {
    const snapshot = options.stages[stageType];
    return snapshot === undefined || snapshot === null || snapshot.stageStatusType !== 'Executed';
  });
  const computedRendererBlameForbidden =
    missingStages.includes('RuntimeLoad') || missingStages.includes('RuntimeObservation');
  // No comparison means no blame: an answer that stopped before the diff (a rejected
  // source, a suspended capability, a rejected observation) must not name a stage.
  const rendererBlameForbidden = options.diff === null
    ? true
    : (options.rendererBlameForbidden ?? computedRendererBlameForbidden);
  return {
    auditVersion: AUDIT_VERSION,
    stageSnapshotVersion: STAGE_SNAPSHOT_VERSION,
    statusType: options.statusType,
    codeType: options.codeType ?? null,
    projectScopeType: options.projectScopeType,
    stageStatuses: statuses,
    missingStages,
    executedStages: STAGE_TYPES.filter((stageType) => !missingStages.includes(stageType)),
    rendererBlameForbidden,
    sourceCheck: options.sourceCheck,
    capabilityGate: options.capabilityGate,
    observationIntegrity: options.observationIntegrity,
    pairs: options.diff === null ? [] : options.diff.pairs,
    findings: options.diff === null ? [] : options.diff.findings,
    counts: options.diff === null ? { errorCount: 0, warningCount: 0 } : options.diff.counts,
    codeTypes: options.diff === null ? [] : options.diff.codeTypes,
    lossTypes: options.diff === null ? [] : options.diff.lossTypes,
    warnings: options.diff === null
      ? warningsForMissingStages(missingStages, rendererBlameForbidden)
      : options.diff.warnings,
    attribution: options.diff === null
      ? emptyAttribution(
          options.rendererBlameForbidden ?? true,
          options.executedOnlySource
            ? 'the project accepted its source only; nothing downstream was executed and nothing is attributed'
            : 'no stage pair could be compared',
        )
      : options.diff.attribution,
    diagnostics: options.diagnostics,
    processes: options.processes,
  };
}

/**
 * Audit a delivery, stage by stage.
 *
 * The order is fixed and each step can stop the audit on its own: the source must be
 * approvable, the target must declare the capabilities the source requires, the
 * runtime observation must be bound to its own frames, and only then are the
 * adjacent executed stages compared.
 */
export async function auditDeliveryRoundtrip(options = {}) {
  if (!isPlainObject(options)) {
    throw new DeliveryAuditError('Options', 'auditDeliveryRoundtrip expects an options object');
  }
  const projectScopeType = options.projectScopeType ?? 'FullDelivery';
  if (!PROJECT_SCOPE_TYPES.includes(projectScopeType)) {
    throw new DeliveryAuditError(
      'OptionProjectScope',
      `projectScopeType must be one of ${PROJECT_SCOPE_TYPES.join(', ')}`,
    );
  }

  const diagnostics = [];
  const processes = [];
  const providedStages = {
    RuntimeLoad: options.runtimeLoad ?? null,
    RuntimeObservation: options.runtimeObservation ?? null,
  };
  let exportStage = null;

  // 1. The source. Without an approved source there is nothing to audit.
  const sourceResult = normalizeStageSnapshot(options.source, { expectedStageType: 'SourceAuthoring', path: '$.source' });
  if (sourceResult.statusType === 'Missing') {
    return assemble({
      statusType: 'Rejected',
      codeType: AUDIT_CODE_TYPES.sourceSnapshotMissing,
      projectScopeType,
      stages: { ...providedStages },
      sourceCheck: null,
      capabilityGate: null,
      observationIntegrity: null,
      diff: null,
      diagnostics: [
        diagnostic(AUDIT_CODE_TYPES.sourceSnapshotMissing, 'no source snapshot was supplied; there is nothing to audit'),
      ],
      processes,
      executedOnlySource: false,
    });
  }
  if (sourceResult.statusType !== 'Ok') {
    return assemble({
      statusType: 'Rejected',
      codeType: AUDIT_CODE_TYPES.sourceSnapshotRejected,
      projectScopeType,
      stages: { ...providedStages },
      sourceCheck: { statusType: 'Failed', diagnostics: sourceResult.diagnostics },
      capabilityGate: null,
      observationIntegrity: null,
      diff: null,
      diagnostics: sourceResult.diagnostics,
      processes,
      executedOnlySource: false,
    });
  }
  const source = sourceResult.value;
  const requiredEffects = normalizeRequiredEffects(
    options.requiredEffects ?? (Array.isArray(options.source.requiredEffects) ? options.source.requiredEffects : []),
  );
  const sourceCheck = checkSourceSnapshot(source, requiredEffects);
  diagnostics.push(...sourceCheck.diagnostics);
  if (sourceCheck.statusType === 'Failed') {
    return assemble({
      statusType: 'Rejected',
      codeType: sourceCheck.diagnostics[0].codeType,
      projectScopeType,
      stages: { SourceAuthoring: source, ...providedStages },
      sourceCheck,
      capabilityGate: null,
      observationIntegrity: null,
      diff: null,
      diagnostics,
      processes,
      executedOnlySource: false,
    });
  }

  // 2. The export readback, either handed in as a snapshot or read back right here.
  if (isPlainObject(options.exportReadback) && typeof options.exportReadback.glbPath === 'string') {
    const readback = await readbackExportedGlb({ ...options.readback, glbPath: options.exportReadback.glbPath, exportProfile: options.exportReadback.exportProfile ?? options.exportProfile });
    if (readback.process !== null) processes.push(readback.process);
    diagnostics.push(...readback.diagnostics);
    if (readback.statusType !== 'Observed') {
      return assemble({
        statusType: 'Rejected',
        codeType: readback.codeType ?? AUDIT_CODE_TYPES.exportReadbackFailed,
        projectScopeType,
        stages: { SourceAuthoring: source, ...providedStages },
        sourceCheck,
        capabilityGate: null,
        observationIntegrity: null,
        diff: null,
        diagnostics,
        processes,
        executedOnlySource: false,
      });
    }
    exportStage = readback.stage;
  } else {
    const exportResult = normalizeStageSnapshot(options.exportReadback, {
      expectedStageType: 'ExportReadback',
      path: '$.exportReadback',
    });
    if (exportResult.statusType === 'Rejected') {
      return assemble({
        statusType: 'Rejected',
        codeType: AUDIT_CODE_TYPES.exportReadbackFailed,
        projectScopeType,
        stages: { SourceAuthoring: source, ...providedStages },
        sourceCheck,
        capabilityGate: null,
        observationIntegrity: null,
        diff: null,
        diagnostics: [...diagnostics, ...exportResult.diagnostics],
        processes,
        executedOnlySource: false,
      });
    }
    exportStage = exportResult.statusType === 'Ok' ? exportResult.value : null;
  }

  // 3. A project that only accepted its source must say so, and must not be carrying
  //    stages it never ran. Accepting the source and quietly ignoring an export that
  //    was supplied would hide a delivery behind an approval.
  if (projectScopeType === 'SourceOnlyProject') {
    const supplied = ['exportReadback', 'runtimeLoad', 'runtimeObservation'].filter(
      (field) => options[field] !== undefined && options[field] !== null,
    );
    if (supplied.length > 0) {
      return assemble({
        statusType: 'Rejected',
        codeType: AUDIT_CODE_TYPES.projectScopeConflict,
        projectScopeType,
        stages: { SourceAuthoring: source, ExportReadback: exportStage, ...providedStages },
        sourceCheck,
        capabilityGate: null,
        observationIntegrity: null,
        diff: null,
        diagnostics: [
          ...diagnostics,
          diagnostic(
            AUDIT_CODE_TYPES.projectScopeConflict,
            `projectScopeType SourceOnlyProject was declared while ${supplied.join(', ')} was supplied; ` +
              'a source only project must not silently drop a stage it also handed over',
            'Error',
            { suppliedFields: supplied },
          ),
        ],
        processes,
        executedOnlySource: true,
      });
    }
    return assemble({
      statusType: 'SourceOnlyAccepted',
      codeType: null,
      projectScopeType,
      stages: { SourceAuthoring: source },
      sourceCheck,
      capabilityGate: options.targetCapabilities === undefined
        ? { statusType: 'NotEvaluated', reasonType: 'NoTargetDeclared', substitutionAppliedType: 'None' }
        : checkTargetCapabilities({ requiredEffects, targetCapabilities: options.targetCapabilities }),
      observationIntegrity: { statusType: 'NotApplicable', codeType: null },
      diff: null,
      diagnostics,
      processes,
      executedOnlySource: true,
    });
  }

  // 4. The capability gate, before any comparison. A target that cannot carry a
  //    required effect suspends the delivery; it never receives a substituted asset.
  if (options.targetCapabilities === undefined || options.targetCapabilities === null) {
    return assemble({
      statusType: 'Rejected',
      codeType: AUDIT_CODE_TYPES.targetCapabilitiesMissing,
      projectScopeType,
      stages: { SourceAuthoring: source, ExportReadback: exportStage, ...providedStages },
      sourceCheck,
      capabilityGate: null,
      observationIntegrity: null,
      diff: null,
      diagnostics: [
        ...diagnostics,
        diagnostic(
          AUDIT_CODE_TYPES.targetCapabilitiesMissing,
          'a full delivery audit needs the target capability declaration; without it a missing effect cannot be ' +
            'distinguished from a silently substituted one',
        ),
      ],
      processes,
      executedOnlySource: false,
    });
  }
  const capabilityGate = checkTargetCapabilities({ requiredEffects, targetCapabilities: options.targetCapabilities });
  if (capabilityGate.statusType === 'SuspendedMissingTargetCapability') {
    return assemble({
      statusType: 'SuspendedMissingTargetCapability',
      codeType: 'SuspendedMissingTargetCapability',
      projectScopeType,
      stages: { SourceAuthoring: source, ExportReadback: exportStage, ...providedStages },
      sourceCheck,
      capabilityGate,
      observationIntegrity: null,
      diff: null,
      diagnostics: [
        ...diagnostics,
        diagnostic(
          'SuspendedMissingTargetCapability',
          capabilityGate.capabilityGap.message,
          'Error',
          { missingEffectTypes: capabilityGate.missingEffectTypes, guidanceType: capabilityGate.capabilityGap.guidanceType },
        ),
      ],
      processes,
      executedOnlySource: false,
    });
  }

  // 5. Without an executed export readback there is no delivery to check, only a source.
  if (exportStage === null || exportStage.stageStatusType !== 'Executed') {
    return assemble({
      statusType: 'IncompleteDelivery',
      codeType: AUDIT_CODE_TYPES.exportReadbackNotExecuted,
      projectScopeType,
      stages: { SourceAuthoring: source, ...providedStages },
      sourceCheck,
      capabilityGate,
      observationIntegrity: null,
      diff: null,
      diagnostics: [
        ...diagnostics,
        diagnostic(
          'ExportReadbackNotExecuted',
          'the delivery claims a full audit but no export readback was executed; the source is the only evidence',
          'Warning',
        ),
      ],
      processes,
      executedOnlySource: false,
    });
  }

  // 6. Normalize the two optional runtime stages.
  const runtimeLoadResult = normalizeStageSnapshot(providedStages.RuntimeLoad, {
    expectedStageType: 'RuntimeLoad',
    path: '$.runtimeLoad',
  });
  const observationResult = normalizeStageSnapshot(providedStages.RuntimeObservation, {
    expectedStageType: 'RuntimeObservation',
    path: '$.runtimeObservation',
  });
  for (const result of [runtimeLoadResult, observationResult]) {
    if (result.statusType === 'Rejected') {
      return assemble({
        statusType: 'Rejected',
        codeType: AUDIT_CODE_TYPES.runtimeStageRejected,
        projectScopeType,
        stages: { SourceAuthoring: source, ExportReadback: exportStage, ...providedStages },
        sourceCheck,
        capabilityGate,
        observationIntegrity: null,
        diff: null,
        diagnostics: [...diagnostics, ...result.diagnostics],
        processes,
        executedOnlySource: false,
      });
    }
  }
  const runtimeLoad = runtimeLoadResult.statusType === 'Ok' ? runtimeLoadResult.value : null;
  const runtimeObservation = observationResult.statusType === 'Ok' ? observationResult.value : null;

  // 7. Frame integrity: a source render may never stand in for a runtime observation.
  const observationIntegrity = checkObservationIntegrity(source, runtimeObservation);
  if (observationIntegrity.statusType === 'Rejected') {
    const rejectedOnMasquerade = observationIntegrity.codeType === DIFF_CODE_TYPES.sourceFrameMasqueradingAsRuntime;
    return assemble({
      statusType: rejectedOnMasquerade ? 'RejectedSourceFrameMasqueradingAsRuntime' : 'RejectedRuntimeObservationUnbound',
      codeType: observationIntegrity.codeType,
      projectScopeType,
      stages: {
        SourceAuthoring: source,
        ExportReadback: exportStage,
        RuntimeLoad: runtimeLoad,
        RuntimeObservation: runtimeObservation,
      },
      sourceCheck,
      capabilityGate,
      observationIntegrity,
      rendererBlameForbidden: true,
      diff: emptyDiff(observationIntegrity.finding),
      diagnostics: [
        ...diagnostics,
        diagnostic(observationIntegrity.codeType, observationIntegrity.finding.message, 'Error'),
      ],
      processes,
      executedOnlySource: false,
    });
  }

  // 8. Compare the adjacent executed stages and attribute the outcome.
  const diff = diffDeliveryStages({
    stages: {
      SourceAuthoring: source,
      ExportReadback: exportStage,
      RuntimeLoad: runtimeLoad,
      RuntimeObservation: runtimeObservation,
    },
    epsilon: options.epsilon,
    transformEpsilon: options.transformEpsilon,
    factorEpsilon: options.factorEpsilon,
    rotationToleranceRadians: options.rotationToleranceRadians,
    scaleTolerance: options.scaleTolerance,
    maximumReportedDifferences: options.maximumReportedDifferences,
  });
  return assemble({
    statusType: diff.statusType,
    codeType: null,
    projectScopeType,
    stages: {
      SourceAuthoring: source,
      ExportReadback: exportStage,
      RuntimeLoad: runtimeLoad,
      RuntimeObservation: runtimeObservation,
    },
    sourceCheck,
    capabilityGate,
    observationIntegrity,
    diff,
    diagnostics,
    processes,
  });
}

function emptyDiff(finding) {
  return {
    statusType: 'Rejected',
    pairs: [],
    findings: finding === null ? [] : [{
      ...finding,
      pairType: null,
      fromStageType: null,
      toStageType: null,
      attributionType: null,
      attributionBasisType: 'NoAttribution',
      rootCauseAttributionType: null,
    }],
    counts: { errorCount: 1, warningCount: 0 },
    codeTypes: [],
    lossTypes: [],
    warnings: [],
    attribution: {
      attributionType: null,
      blamedStageType: null,
      pairType: null,
      basisType: 'ObservationRejected',
      rendererBlameForbidden: true,
      candidateAttributionTypes: [],
      note:
        'the runtime observation was rejected before any comparison, so no stage is blamed and the renderer in ' +
        'particular is not blamed',
    },
  };
}

export {
  ATTRIBUTION_TYPES,
  BASIS_CONVERSION_TYPES,
  DIFF_CODE_TYPE_LIST,
  DIFF_CODE_TYPES,
  FRAME_ROLE_TYPES,
  GEOMETRY_COMPARE_MODE_TYPES,
  OBJECT_TYPE_TYPES,
  PROJECT_SCOPE_TYPES,
  RENDER_EFFECT_TYPES,
  STAGE_STATUS_TYPES,
  STAGE_TYPES,
  STAGE_SNAPSHOT_VERSION,
  UNIT_DRIFT_TYPES,
} from './stage_snapshot.mjs';
export { checkObservationIntegrity };
export { CAPABILITY_STATUS_TYPES, CapabilityGateError } from './capability_gate.mjs';
export { StageSnapshotError } from './stage_snapshot.mjs';
