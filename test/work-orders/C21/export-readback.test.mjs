// Work order C21 — positive case 1: a real exported container is read back by another
// process, and the loss is named.
//
// Three exports are built from the same authored geometry and compared against the
// same approved source snapshot:
//
//   * one where the unit was baked into the coordinates (a `100x` drift),
//   * one where the unit lives in a node scale (the same drift, other evidence),
//   * one where the alpha mask arrived opaque and two texture channels are gone,
//   * one where the axis conversion happened but nobody declared it.
//
// The readback is a separate Node process in every case: it is handed a path and the
// transport conventions the export step declared, and nothing else. The assertions are
// made against what that process decoded, so a passing test says the audit read the
// file rather than repeating the fixture.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  auditDeliveryRoundtrip,
  readbackExportedGlb,
} from '../../../plugins/asset-compiler/roundtrip/index.mjs';
import {
  GEOMETRY_LOSS_TYPES,
  HIERARCHY_MISMATCH_TYPES,
  MATERIAL_LOSS_TYPES,
} from '../../../plugins/asset-compiler/roundtrip/diff_engine.mjs';
import {
  CONVERTED_AXES_EXTRAS,
  UNDECLARED_AXES_EXTRAS,
  buildLeafGlb,
  capableTarget,
  leafSourceSnapshot,
  writeContainer,
} from './fixtures.mjs';
import { assertNoMachinePath, corruptByte } from '../C17/fixtures.mjs';

function lossTypesOf(findings) {
  return findings.map((entry) => entry.detail?.lossType ?? entry.detail?.driftType ?? entry.detail?.mismatchType).sort();
}

async function auditOf(t, options) {
  const source = leafSourceSnapshot(t);
  const audit = await auditDeliveryRoundtrip({
    source,
    targetCapabilities: capableTarget(),
    requiredEffects: source.requiredEffects,
    ...options,
  });
  return { source, audit };
}

test('a container whose coordinates were baked to 100x is a unit drift, not a geometry loss', async (t) => {
  const { path } = writeContainer(t, 'baked-drift', buildLeafGlb({ positionScale: 100, extras: CONVERTED_AXES_EXTRAS }).bytes);
  const { audit } = await auditOf(t, { exportReadback: { glbPath: path } });

  assert.equal(audit.statusType, 'LossAttributed');
  assert.equal(audit.attribution.attributionType, 'ExportCompilerLoss');
  assert.equal(audit.attribution.blamedStageType, 'ExportReadback');
  assert.equal(audit.attribution.pairType, 'SourceAuthoringToExportReadback');

  const [drift] = audit.findings;
  assert.equal(drift.codeType, 'UnitScaleDrift');
  assert.equal(drift.detail.driftType, 'ScaleFactor');
  assert.equal(drift.detail.scaleFactor, 100);
  assert.equal(drift.detail.basisType, 'DecodedGeometry');
  assert.equal(drift.detail.directionType, 'SourceToTargetMagnification');
  assert.equal(drift.detail.sourceMetersPerUnit, 1);
  assert.equal(drift.detail.targetMetersPerUnit, 1);
  assert.equal(drift.attributionType, 'ExportCompilerLoss');

  // The geometry itself is intact: the comparison divided the drift out and says so,
  // instead of reporting a vertex mismatch the artist would chase in the wrong tool.
  const pair = audit.pairs[0];
  assert.equal(pair.geometry.compareModeType, 'DecodedStreams');
  assert.equal(pair.geometry.comparisonStatusType, 'Equivalent');
  assert.equal(pair.geometry.normalizationAppliedType, 'UnitDriftDividedOut');
  assert.ok(Math.abs(pair.geometry.normalizationFactor - 0.01) < 1e-12);
  assert.equal(lossTypesOf(audit.findings).filter((entry) => entry === 'VertexPositionMismatch').length, 0);
  assert.equal(audit.findings.length, 1, JSON.stringify(audit.findings, null, 2));
});

test('a unit drift carried by a node scale is reported through the node authority', async (t) => {
  const { path } = writeContainer(
    t,
    'node-scale-drift',
    buildLeafGlb({ nodeScale: [100, 100, 100], extras: CONVERTED_AXES_EXTRAS }).bytes,
  );
  const { audit } = await auditOf(t, { exportReadback: { glbPath: path } });

  assert.equal(audit.statusType, 'LossAttributed');
  assert.equal(audit.findings.length, 1);
  const [drift] = audit.findings;
  assert.equal(drift.codeType, 'UnitScaleDrift');
  assert.equal(drift.detail.basisType, 'NodeTransform');
  assert.equal(drift.detail.scaleFactor, 100);
  assert.equal(drift.detail.nodeScaleFactor, 100);
  assert.equal(drift.detail.geometryRatio, 1);
  // The scaled node is the same loss, already named: it is not repeated as a
  // hierarchy transform drift.
  assert.equal(audit.codeTypes.includes('HierarchyMismatch'), false);
});

test('an AlphaMask that arrives as OPAQUE loses the cut-out and the two texture channels', async (t) => {
  const { path } = writeContainer(
    t,
    'material-loss',
    buildLeafGlb({
      alphaModeType: 'Opaque',
      includeNormalChannel: false,
      includeMetallicRoughnessChannel: false,
      extras: CONVERTED_AXES_EXTRAS,
    }).bytes,
  );
  const { audit } = await auditOf(t, { exportReadback: { glbPath: path } });

  assert.equal(audit.statusType, 'LossAttributed');
  assert.equal(audit.attribution.attributionType, 'ExportCompilerLoss');
  assert.deepEqual(lossTypesOf(audit.findings), [
    'AlphaMaskRegressed',
    'MetallicRoughnessChannelLost',
    'NormalChannelLost',
  ]);

  const alpha = audit.findings.find((entry) => entry.detail.lossType === 'AlphaMaskRegressed');
  assert.equal(alpha.codeType, 'MaterialSemanticLoss');
  assert.equal(alpha.severityType, 'Error');
  assert.equal(alpha.detail.expectedAlphaModeType, 'Mask');
  assert.equal(alpha.detail.actualAlphaModeType, 'Opaque');
  assert.equal(alpha.detail.expectedAlphaCutoff, 0.4);
  assert.equal(alpha.detail.requiredEffectType, 'AlphaMask');

  const normal = audit.findings.find((entry) => entry.detail.lossType === 'NormalChannelLost');
  assert.equal(normal.detail.expectedContentDigest.startsWith('sha256:'), true);
  assert.equal(normal.detail.requiredEffectType, 'NormalMapping');

  // Geometry survived: the loss is in the material block, and the report says so.
  assert.equal(audit.pairs[0].geometry.comparisonStatusType, 'Equivalent');
});

test('a Y-up container that declares no conversion is an axis drift', async (t) => {
  const { path } = writeContainer(t, 'axis-drift', buildLeafGlb({ extras: UNDECLARED_AXES_EXTRAS }).bytes);
  const { audit } = await auditOf(t, { exportReadback: { glbPath: path } });

  assert.equal(audit.statusType, 'LossAttributed');
  assert.deepEqual(
    audit.findings.map((entry) => [entry.codeType, entry.detail.driftType, entry.detail.detailType]),
    [['UnitScaleDrift', 'AxisOrientation', 'UndeclaredAxisChange']],
  );
  const [drift] = audit.findings;
  assert.deepEqual(drift.detail.sourceAxes, { upAxisType: 'Z', forwardAxisType: '-Y', handednessType: 'Right' });
  assert.deepEqual(drift.detail.targetAxes, { upAxisType: 'Y', forwardAxisType: '+Z', handednessType: 'Right' });
  assert.equal(drift.detail.conversionFromAuthoringType, 'Identity');
  assert.equal(audit.attribution.attributionType, 'ExportCompilerLoss');
});

test('a faithful export verifies, and only the executed stages are reported', async (t) => {
  const { path } = writeContainer(t, 'faithful', buildLeafGlb({ extras: CONVERTED_AXES_EXTRAS }).bytes);
  const { audit } = await auditOf(t, { exportReadback: { glbPath: path } });

  assert.equal(audit.statusType, 'Verified');
  assert.equal(audit.codeType, null);
  assert.deepEqual(audit.findings, []);
  assert.equal(audit.counts.errorCount, 0);
  assert.deepEqual(audit.executedStages, ['SourceAuthoring', 'ExportReadback']);
  assert.deepEqual(audit.missingStages, ['RuntimeLoad', 'RuntimeObservation']);
  assert.equal(audit.rendererBlameForbidden, true);
  assert.equal(audit.attribution.attributionType, null);
  assert.equal(audit.attribution.note.includes('every executed pair agreed'), true);

  // The two stages that were never executed are still named, with their status.
  const byStage = Object.fromEntries(audit.stageStatuses.map((entry) => [entry.stageType, entry]));
  assert.equal(byStage.SourceAuthoring.stageStatusType, 'Executed');
  assert.equal(byStage.ExportReadback.stageStatusType, 'Executed');
  assert.equal(byStage.RuntimeLoad.stageStatusType, 'NotExecutedUnknown');
  assert.equal(byStage.RuntimeObservation.stageStatusType, 'NotExecutedUnknown');
});

test('the readback is an independent process that reads the file, not the declaration', async (t) => {
  const { path } = writeContainer(t, 'independence', buildLeafGlb({ alphaCutoff: 0.2, extras: CONVERTED_AXES_EXTRAS }).bytes);
  const readback = await readbackExportedGlb({ glbPath: path });

  assert.equal(readback.statusType, 'Observed');
  assert.equal(readback.stage.authorityType, 'IndependentProcess');
  assert.equal(readback.process.roleType, 'NodeReadback');
  assert.equal(readback.process.shell, false);
  assert.equal(readback.process.exitCode, 0);
  assert.equal(readback.geometryCompareModeType, 'DecodedStreams');
  // The process re-derived the digest from the embedded bytes; it did not receive it.
  const baseColor = readback.stage.materials[0].channels.BaseColor;
  assert.equal(baseColor.contentDigest.startsWith('sha256:'), true);
  assert.equal(baseColor.storageType, 'Embedded');

  // The source declares 0.4; the file carries 0.2. The audit reports the file's value,
  // which is only possible because the number came from decoding, not from the fixture.
  const source = leafSourceSnapshot(t);
  const audit = await auditDeliveryRoundtrip({
    source,
    exportReadback: readback.stage,
    targetCapabilities: capableTarget(),
    requiredEffects: source.requiredEffects,
  });
  const cutoff = audit.findings.find((entry) => entry.detail.lossType === 'AlphaCutoffDrifted');
  assert.ok(cutoff !== undefined, JSON.stringify(audit.findings, null, 2));
  assert.equal(cutoff.detail.expectedAlphaCutoff, 0.4);
  assert.equal(cutoff.detail.actualAlphaCutoff, 0.2);
  assert.equal(cutoff.attributionType, 'ExportCompilerLoss');
});

test('a corrupt container fails the readback instead of being certified', async (t) => {
  const bytes = buildLeafGlb({ extras: CONVERTED_AXES_EXTRAS }).bytes;
  const corrupt = corruptByte(bytes, 40);
  const { path } = writeContainer(t, 'corrupt', corrupt);
  const readback = await readbackExportedGlb({ glbPath: path });
  assert.equal(readback.statusType, 'Failed');
  assert.equal(readback.codeType, 'ExportReadbackFailed');
  assert.equal(readback.stage, null);
  assert.equal(readback.process.exitCode === 0, false);
  assert.ok(readback.diagnostics.length > 0);

  const source = leafSourceSnapshot(t);
  const audit = await auditDeliveryRoundtrip({
    source,
    exportReadback: { glbPath: path },
    targetCapabilities: capableTarget(),
    requiredEffects: source.requiredEffects,
  });
  assert.equal(audit.statusType, 'Rejected');
  assert.equal(audit.codeType, 'ExportReadbackFailed');
  assert.deepEqual(audit.findings, []);
  assert.equal(audit.rendererBlameForbidden, true);
});

test('a missing container is reported honestly and never as a clean readback', async (t) => {
  const { directory } = writeContainer(t, 'missing', buildLeafGlb().bytes);
  const readback = await readbackExportedGlb({ glbPath: `${directory}/never-written.glb` });
  assert.equal(readback.statusType, 'Failed');
  assert.equal(readback.codeType, 'GlbMissing');
  assert.equal(readback.stage, null);
  assert.equal(readback.process, null, 'no process may be started for a file that does not exist');
});

test('the audit result echoes no machine path', async (t) => {
  const { path } = writeContainer(t, 'no-path', buildLeafGlb({ extras: CONVERTED_AXES_EXTRAS }).bytes);
  const { audit } = await auditOf(t, { exportReadback: { glbPath: path } });
  assertNoMachinePath(audit);
});

test('every reported loss belongs to the exported vocabulary', async (t) => {
  const variants = [
    buildLeafGlb({ positionScale: 100, extras: CONVERTED_AXES_EXTRAS }).bytes,
    buildLeafGlb({ nodeScale: [0.01, 0.01, 0.01], extras: CONVERTED_AXES_EXTRAS }).bytes,
    buildLeafGlb({ alphaModeType: 'Opaque', includeNormalChannel: false, extras: CONVERTED_AXES_EXTRAS }).bytes,
    buildLeafGlb({ extras: UNDECLARED_AXES_EXTRAS }).bytes,
  ];
  const known = new Set([...MATERIAL_LOSS_TYPES, ...GEOMETRY_LOSS_TYPES, ...HIERARCHY_MISMATCH_TYPES]);
  let checked = 0;
  for (const [index, bytes] of variants.entries()) {
    const { path } = writeContainer(t, `vocabulary-${index}`, bytes);
    const { audit } = await auditOf(t, { exportReadback: { glbPath: path } });
    for (const finding of audit.findings) {
      const lossType = finding.detail?.lossType ?? finding.detail?.mismatchType;
      if (lossType === undefined) continue;
      assert.equal(known.has(lossType), true, `unlisted loss type ${lossType}`);
      checked += 1;
    }
  }
  assert.ok(checked >= 2, `the suite should exercise several loss types, saw ${checked}`);
});
