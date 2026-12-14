// Work order C21 — positive case 3: the four stage attribution, and a real export.
//
// The three attributions are separated here by *what the stages agree on*, exactly as
// `CORE_PROTOCOL.md` §3 orders the investigation:
//
//   export disagrees with the source            -> ExportCompilerLoss
//   export agrees, loaded state disagrees       -> LoaderAdapterLoss
//   export and load agree, the frame disagrees  -> RuntimeRendererObservationDiff
//
// The last part of the file runs the same audit against a container that a real Blender
// 4.5.13 exported. With no reachable Blender the suite takes the honest branch: the
// discovery answers `ToolMissing`, the export step answers `Unavailable`, and nothing is
// fabricated. That branch is asserted, never skipped.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  auditDeliveryRoundtrip,
  readbackExportedGlb,
} from '../../../plugins/asset-compiler/roundtrip/index.mjs';
import {
  CONVERTED_AXES_EXTRAS,
  buildLeafGlb,
  capableTarget,
  leafSourceSnapshot,
  loadSnapshotFrom,
  observationSnapshot,
  writeContainer,
} from './fixtures.mjs';
import { detectBlender, exportSceneWithBlender, ISOLATION_PREFIX } from './support.mjs';

/** A source whose node tree is the two node container the fixture builder writes. */
function harness(t) {
  const source = leafSourceSnapshot(t);
  const { path } = writeContainer(t, 'attribution', buildLeafGlb({ extras: CONVERTED_AXES_EXTRAS }).bytes);
  return { source, glbPath: path };
}

function attributionOf(findings) {
  return [...new Set(findings.map((entry) => entry.attributionType))];
}

test('a node the exporter wrote and the loader dropped is a loader adapter loss', async (t) => {
  const { source, glbPath } = harness(t);
  const readback = await readbackExportedGlb({ glbPath });
  assert.equal(readback.statusType, 'Observed');

  const lossyLoad = loadSnapshotFrom(readback.stage, { omitNodePaths: ['Fence/Post'] });
  const audit = await auditDeliveryRoundtrip({
    source,
    exportReadback: readback.stage,
    runtimeLoad: lossyLoad,
    targetCapabilities: capableTarget(),
    requiredEffects: source.requiredEffects,
  });

  assert.equal(audit.statusType, 'LossAttributed');
  assert.equal(audit.attribution.attributionType, 'LoaderAdapterLoss');
  assert.equal(audit.attribution.blamedStageType, 'RuntimeLoad');
  assert.equal(audit.attribution.pairType, 'ExportReadbackToRuntimeLoad');
  assert.deepEqual(attributionOf(audit.findings), ['LoaderAdapterLoss']);

  const [missing] = audit.findings;
  assert.equal(missing.codeType, 'HierarchyMismatch');
  assert.equal(missing.detail.mismatchType, 'MissingNode');
  assert.equal(missing.detail.nodePath, 'Fence/Post');
  assert.equal(missing.severityType, 'Error');

  // The pair states are the evidence for the attribution: the export agreed, the load did
  // not. Reversing that order would send the fix to the exporter.
  assert.deepEqual(
    audit.pairs.map((entry) => [entry.pairType, entry.statusType, entry.attributionType]),
    [
      ['SourceAuthoringToExportReadback', 'Consistent', 'ExportCompilerLoss'],
      ['ExportReadbackToRuntimeLoad', 'Different', 'LoaderAdapterLoss'],
    ],
  );
  assert.equal(audit.pairs[0].geometry.comparisonStatusType, 'Equivalent');
  assert.equal(audit.rendererBlameForbidden, true, 'the observation stage never ran');
});

test('a frame that disagrees while the state agrees is a rendering difference', async (t) => {
  const { source, glbPath } = harness(t);
  const readback = await readbackExportedGlb({ glbPath });
  const load = loadSnapshotFrom(readback.stage);
  // The mask and the normal detail are in the loaded state and absent from the frame.
  const observation = observationSnapshot(load, { observedEffectTypes: ['DoubleSided'] });
  const audit = await auditDeliveryRoundtrip({
    source,
    exportReadback: readback.stage,
    runtimeLoad: load,
    runtimeObservation: observation,
    targetCapabilities: capableTarget(),
    requiredEffects: source.requiredEffects,
  });

  assert.equal(audit.statusType, 'LossAttributed');
  assert.equal(audit.attribution.attributionType, 'RuntimeRendererObservationDiff');
  assert.equal(audit.attribution.blamedStageType, 'RuntimeObservation');
  assert.equal(audit.attribution.pairType, 'RuntimeLoadToRuntimeObservation');
  assert.deepEqual(attributionOf(audit.findings), ['RuntimeRendererObservationDiff']);

  assert.deepEqual(
    audit.findings.map((entry) => [entry.codeType, entry.detail.lossType, entry.detail.effectType]),
    [
      ['MaterialSemanticLoss', 'EffectNotObserved', 'AlphaMask'],
      ['MaterialSemanticLoss', 'EffectNotObserved', 'NormalMapping'],
    ],
  );
  assert.equal(audit.rendererBlameForbidden, false);
  assert.deepEqual(audit.missingStages, []);
  assert.equal(audit.pairs[2].geometry.comparisonStatusType, 'NotRun');
});

test('four agreeing stages verify with no attribution at all', async (t) => {
  const { source, glbPath } = harness(t);
  const readback = await readbackExportedGlb({ glbPath });
  const load = loadSnapshotFrom(readback.stage);
  const observation = observationSnapshot(load);
  const audit = await auditDeliveryRoundtrip({
    source,
    exportReadback: readback.stage,
    runtimeLoad: load,
    runtimeObservation: observation,
    targetCapabilities: capableTarget(),
    requiredEffects: source.requiredEffects,
  });

  assert.equal(audit.statusType, 'Verified');
  assert.deepEqual(audit.findings, []);
  assert.equal(audit.attribution.attributionType, null);
  assert.equal(audit.rendererBlameForbidden, false);
  assert.deepEqual(audit.missingStages, []);
  assert.deepEqual(audit.executedStages, ['SourceAuthoring', 'ExportReadback', 'RuntimeLoad', 'RuntimeObservation']);
  assert.equal(audit.observationIntegrity.statusType, 'Bound');
  assert.equal(audit.pairs.length, 3);
  assert.deepEqual(audit.pairs.map((entry) => entry.statusType), ['Consistent', 'Consistent', 'Consistent']);
});

test('a later pair is deferred to the pair that already diverged', async (t) => {
  const { source } = harness(t);
  // This export lost the alpha mask, so the compiler is the stage under investigation.
  const { path: lossyPath } = writeContainer(
    t,
    'upstream-diverged',
    buildLeafGlb({ alphaModeType: 'Opaque', extras: CONVERTED_AXES_EXTRAS }).bytes,
  );
  const readback = await readbackExportedGlb({ glbPath: lossyPath });
  const load = loadSnapshotFrom(readback.stage, { omitNodePaths: ['Fence/Post'] });
  const audit = await auditDeliveryRoundtrip({
    source,
    exportReadback: readback.stage,
    runtimeLoad: load,
    targetCapabilities: capableTarget(),
    requiredEffects: source.requiredEffects,
  });

  assert.equal(audit.statusType, 'LossAttributed');
  assert.equal(audit.attribution.attributionType, 'ExportCompilerLoss');
  assert.equal(audit.attribution.pairType, 'SourceAuthoringToExportReadback');
  // The loader also dropped a node, but the loader is not accused while the export is
  // already known to differ: the finding is deferred, and says so.
  const loaderFinding = audit.findings.find((entry) => entry.pairType === 'ExportReadbackToRuntimeLoad');
  assert.ok(loaderFinding !== undefined);
  assert.equal(loaderFinding.attributionType, 'ExportCompilerLoss');
  assert.equal(loaderFinding.attributionBasisType, 'DeferredToUpstreamPair');
  assert.equal(loaderFinding.rootCausePairType, 'SourceAuthoringToExportReadback');
  assert.equal(audit.findings.some((entry) => entry.attributionType === 'LoaderAdapterLoss'), false);

  // The export finding itself keeps its direct attribution.
  const alpha = audit.findings.find((entry) => entry.detail.lossType === 'AlphaMaskRegressed');
  assert.equal(alpha.attributionBasisType, 'Direct');
  assert.equal(audit.findings.filter((entry) => entry.severityType === 'Error').length, 2);
});

// ---------------------------------------------------------------------------------------------
// The real tool
// ---------------------------------------------------------------------------------------------

/**
 * The declaration of the scene `fixtures/export_scene.py` builds.
 *
 * It is written in the authoring basis (Z-up, metres) and says nothing about how glTF
 * records things: the export profile declares the transport conversion, and the audit
 * checks the delivered numbers against this declaration through that declared basis.
 */
function realExportSourceSnapshot() {
  return {
    stageType: 'SourceAuthoring',
    revisionId: 'rev:stage-export-001',
    approval: { approvalType: 'Approved', approvedBy: 'art-lead', approvedAtUtc: '2026-12-13T00:00:00.000Z' },
    unit: { lengthUnitType: 'Meter', metersPerUnit: 1 },
    axes: { upAxisType: 'Z', forwardAxisType: '-Y', handednessType: 'Right' },
    hierarchy: [
      {
        nodePath: 'Stage',
        objectType: 'Mesh',
        meshIndex: 0,
        meshName: 'StageMesh',
        transform: { translation: [0, 0, 0], rotationQuaternion: [0, 0, 0, 1], scale: [1, 1, 1] },
      },
      {
        nodePath: 'Screen',
        objectType: 'Mesh',
        meshIndex: 1,
        meshName: 'ScreenMesh',
        transform: { translation: [3, 0, 0], rotationQuaternion: [0, 0, 0, 1], scale: [1, 1, 1] },
      },
    ],
    geometry: {
      compareModeType: 'SummaryOnly',
      meshCount: 2,
      primitiveCount: 2,
      triangleCount: 14,
      uvChannels: [0],
      materialSlots: [0],
      hasNormals: true,
    },
    materials: [
      {
        slotIndex: 0,
        materialName: 'MatStage',
        alphaModeType: 'Opaque',
        doubleSided: true,
        baseColorFactor: [0.6, 0.45, 0.3, 1],
        metallicFactor: 0,
        roughnessFactor: 0.4,
        emissiveFactor: [0, 0, 0],
      },
    ],
    effectTypes: [],
    frames: [],
    requiredEffects: ['DoubleSided'],
  };
}

const EXPORT_PROFILE = Object.freeze({
  metersPerUnit: 1,
  lengthUnitType: 'Meter',
  axes: { upAxisType: 'Y', forwardAxisType: '+Z', handednessType: 'Right', conversionFromAuthoringType: 'ZUpToYUp' },
  exporterName: 'blender-gltf-exporter',
  authorityType: 'ExportProfileDeclaration',
});

const detection = detectBlender();

if (detection.statusType === 'Found') {
  test('real: Blender 4.5.13 exports a GLB and an independent process verifies the delivery', async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'c21 blender export '));
    t.after(() => rmSync(directory, { recursive: true, force: true }));

    const exported = await exportSceneWithBlender({
      binaryPath: detection.binaryPath,
      scriptPath: join(import.meta.dirname, 'fixtures', 'export_scene.py'),
      outputDirectory: directory,
      timeoutMs: 300000,
    });
    assert.equal(exported.statusType, 'Exported', JSON.stringify(exported.diagnostics));
    assert.equal(exported.processResult.exitCode, 0);
    assert.match(exported.report.blenderVersion, /^4\.\d+\.\d+/);
    assert.deepEqual(exported.report.blenderVersionTuple.slice(0, 2), [4, 5]);
    assert.deepEqual(exported.report.objectNames, ['Stage', 'Screen']);
    assert.equal(exported.report.totalTriangleCount, 14);
    assert.equal(exported.report.doubleSided, true);
    // Isolation: the argv was assembled as an array, never through a shell.
    assert.equal(exported.command.shell, false);
    assert.equal(exported.command.isolationFlagCount, ISOLATION_PREFIX.length);
    assert.equal(ISOLATION_PREFIX.includes('--factory-startup'), true);
    assert.equal(ISOLATION_PREFIX.includes('--disable-autoexec'), true);

    const readback = await readbackExportedGlb({ glbPath: exported.glbPath, exportProfile: EXPORT_PROFILE });
    assert.equal(readback.statusType, 'Observed', JSON.stringify(readback.diagnostics));
    assert.equal(readback.stage.authorityType, 'IndependentProcess');
    assert.equal(readback.stage.unit.metersPerUnit, 1);
    assert.equal(readback.stage.unit.declarationSourceType, 'ExportProfileDeclaration');
    assert.equal(readback.stage.axes.upAxisType, 'Y');
    assert.equal(readback.stage.axes.conversionFromAuthoringType, 'ZUpToYUp');

    // What the independent process decoded agrees with what the export step reported.
    assert.equal(readback.stage.geometry.triangleCount, exported.report.totalTriangleCount);
    assert.deepEqual(readback.stage.hierarchy.map((node) => node.nodePath), exported.report.objectNames);
    assert.equal(readback.stage.materials.length, 1);
    assert.equal(readback.stage.materials[0].materialName, 'MatStage');
    assert.equal(readback.stage.materials[0].alphaModeType, 'Opaque');
    assert.equal(readback.stage.materials[0].doubleSided, true);

    const source = realExportSourceSnapshot();
    const audit = await auditDeliveryRoundtrip({
      source,
      exportReadback: readback.stage,
      targetCapabilities: capableTarget(),
      requiredEffects: source.requiredEffects,
    });
    assert.equal(audit.statusType, 'Verified', JSON.stringify(audit.findings, null, 2));
    assert.deepEqual(audit.findings, []);
    assert.equal(audit.attribution.attributionType, null);
    assert.deepEqual(audit.executedStages, ['SourceAuthoring', 'ExportReadback']);
    assert.deepEqual(audit.missingStages, ['RuntimeLoad', 'RuntimeObservation']);
    assert.equal(audit.rendererBlameForbidden, true);
    // The geometry comparison across a summary and a decoded stream says so honestly.
    assert.equal(audit.pairs[0].geometry.compareModeType, 'SummaryOnly');
    assert.equal(audit.pairs[0].hierarchy.basisConversionType, 'ZUpToYUp');
  });
} else {
  test('real: with no reachable Blender the export step answers ToolMissing instead of fabricating a container', async (t) => {
    assert.equal(detection.statusType, 'Missing');
    assert.equal(detection.codeType, 'ToolMissing');
    assert.equal(detection.binaryPath, null);
    assert.equal(detection.diagnostics[0].codeType, 'ToolMissing');
    assert.equal(Array.isArray(detection.searchedSourceTypes), true);

    const withoutTool = await exportSceneWithBlender({
      binaryPath: null,
      scriptPath: join(import.meta.dirname, 'fixtures', 'export_scene.py'),
    });
    assert.equal(withoutTool.statusType, 'Unavailable');
    assert.equal(withoutTool.codeType, 'ToolMissing');
    assert.equal(withoutTool.glbPath, null);
    assert.equal(withoutTool.processResult, null, 'no process may be started without a tool');

    // And the audit refuses to call a source only delivery verified.
    const source = realExportSourceSnapshot();
    const audit = await auditDeliveryRoundtrip({ source, targetCapabilities: capableTarget() });
    assert.equal(audit.statusType, 'IncompleteDelivery');
    assert.deepEqual(audit.missingStages, ['ExportReadback', 'RuntimeLoad', 'RuntimeObservation']);
    assert.equal(audit.rendererBlameForbidden, true);
    assert.deepEqual(audit.findings, []);
  });
}
