// Work order C21 — positive case 2: a project that only ever accepted its source.
//
// A studio can approve a source scene and stop there. The honest answer to that is
// "the source is accepted, and the three delivery stages remain unknown" — not an
// error demanding a runtime nobody promised, and not a silent claim that the runtime
// was tested.
//
// What is asserted here:
//
//   * the audit accepts the source on its own terms and says `SourceOnlyAccepted`;
//   * ExportReadback, RuntimeLoad and RuntimeObservation keep `NotExecutedUnknown`,
//     appear in `missingStages`, and contribute no finding at all;
//   * `rendererBlameForbidden` is true and no attribution is made;
//   * a source that is not approved, that declares an effect it does not carry, or a
//     project that claims "source only" while handing over a stage, is rejected.

import assert from 'node:assert/strict';
import test from 'node:test';

import { auditDeliveryRoundtrip } from '../../../plugins/asset-compiler/roundtrip/index.mjs';
import { CONVERTED_AXES_EXTRAS, buildLeafGlb, leafSourceSnapshot, writeContainer } from './fixtures.mjs';

async function sourceOnly(t, source, extra = {}) {
  return auditDeliveryRoundtrip({ projectScopeType: 'SourceOnlyProject', source, ...extra });
}

test('an approved source is accepted while every downstream stage stays unknown', async (t) => {
  const source = leafSourceSnapshot(t);
  const audit = await sourceOnly(t, source);

  assert.equal(audit.statusType, 'SourceOnlyAccepted');
  assert.equal(audit.codeType, null);
  assert.equal(audit.projectScopeType, 'SourceOnlyProject');
  assert.equal(audit.sourceCheck.statusType, 'Passed');
  assert.equal(audit.sourceCheck.sourceRevisionId, 'rev:leaf-fence-007');
  assert.deepEqual(audit.findings, []);
  assert.deepEqual(audit.pairs, []);
  assert.equal(audit.counts.errorCount, 0);

  const byStage = Object.fromEntries(audit.stageStatuses.map((entry) => [entry.stageType, entry]));
  assert.equal(byStage.SourceAuthoring.stageStatusType, 'Executed');
  assert.equal(byStage.SourceAuthoring.authorityType, 'Declared');
  assert.match(byStage.SourceAuthoring.stageDigest, /^sha256:[0-9a-f]{64}$/);
  for (const stageType of ['ExportReadback', 'RuntimeLoad', 'RuntimeObservation']) {
    assert.equal(byStage[stageType].stageStatusType, 'NotExecutedUnknown', stageType);
    assert.equal(byStage[stageType].stageDigest, null, stageType);
    assert.equal(byStage[stageType].missingReasonType, 'NotExecuted', stageType);
  }
  assert.deepEqual(audit.missingStages, ['ExportReadback', 'RuntimeLoad', 'RuntimeObservation']);
  assert.deepEqual(audit.executedStages, ['SourceAuthoring']);

  // Nothing is blamed, and the renderer in particular cannot be: it never ran.
  assert.equal(audit.rendererBlameForbidden, true);
  assert.equal(audit.attribution.attributionType, null);
  assert.equal(audit.attribution.blamedStageType, null);
  assert.deepEqual(audit.attribution.candidateAttributionTypes, []);
  assert.equal(audit.attribution.note.includes('accepted its source only'), true);

  // The staged warnings say why each missing stage is unknown, in the same words.
  const unknownWarnings = audit.warnings.filter((entry) => entry.codeType === 'StageNotExecuted');
  assert.deepEqual(unknownWarnings.map((entry) => entry.stageType), ['ExportReadback', 'RuntimeLoad', 'RuntimeObservation']);
  for (const warning of unknownWarnings) {
    assert.equal(warning.stageStatusType, 'NotExecutedUnknown');
    assert.equal(warning.severityType, 'Warning');
  }
  assert.equal(audit.warnings.some((entry) => entry.codeType === 'RendererBlameForbidden'), true);
});

test('a source only project is not asked for a target capability declaration', async (t) => {
  const source = leafSourceSnapshot(t);
  const audit = await sourceOnly(t, source);
  assert.equal(audit.capabilityGate.statusType, 'NotEvaluated');
  assert.equal(audit.capabilityGate.reasonType, 'NoTargetDeclared');
  assert.equal(audit.statusType, 'SourceOnlyAccepted');
});

test('an unapproved source is rejected before anything is reported as accepted', async (t) => {
  const source = leafSourceSnapshot(t, { approvalType: 'Pending' });
  const audit = await sourceOnly(t, source);
  assert.equal(audit.statusType, 'Rejected');
  assert.equal(audit.codeType, 'SourceNotApproved');
  assert.equal(audit.sourceCheck.statusType, 'Failed');
  assert.equal(audit.findings.length, 0);
  assert.equal(audit.attribution.attributionType, null);
  assert.equal(audit.rendererBlameForbidden, true);
});

test('a source snapshot with no approval record at all is rejected, not assumed approved', async (t) => {
  const source = leafSourceSnapshot(t);
  delete source.approval;
  const audit = await sourceOnly(t, source);
  assert.equal(audit.statusType, 'Rejected');
  assert.equal(audit.codeType, 'SourceSnapshotRejected');
  assert.equal(audit.sourceCheck.statusType, 'Failed');
  assert.ok(audit.diagnostics.some((entry) => entry.codeType === 'SourceApprovalMissing'));
  assert.deepEqual(audit.findings, []);
});

test('a required effect the source does not actually carry is rejected', async (t) => {
  const source = leafSourceSnapshot(t);
  source.requiredEffects = ['AlphaMask', 'VolumetricLighting'];
  const audit = await sourceOnly(t, source);
  assert.equal(audit.statusType, 'Rejected');
  assert.equal(audit.codeType, 'RequiredEffectNotDeclared');
  assert.deepEqual(audit.sourceCheck.diagnostics[0].detail.requiredEffectTypes, ['VolumetricLighting']);
  assert.deepEqual(audit.sourceCheck.impliedEffectTypes.sort(), ['AlphaMask', 'DoubleSided', 'NormalMapping']);
});

test('a source only project that also hands over a stage is a scope conflict, not a quiet drop', async (t) => {
  const source = leafSourceSnapshot(t);
  const { path } = writeContainer(t, 'scope-conflict', buildLeafGlb({ extras: CONVERTED_AXES_EXTRAS }).bytes);
  const audit = await auditDeliveryRoundtrip({
    projectScopeType: 'SourceOnlyProject',
    source,
    exportReadback: { glbPath: path },
  });
  assert.equal(audit.statusType, 'Rejected');
  assert.equal(audit.codeType, 'ProjectScopeConflict');
  assert.deepEqual(audit.diagnostics.at(-1).detail.suppliedFields, ['exportReadback']);
  // The stage that was handed over is still named as executed: nothing is hidden.
  const byStage = Object.fromEntries(audit.stageStatuses.map((entry) => [entry.stageType, entry]));
  assert.equal(byStage.ExportReadback.stageStatusType, 'Executed');
});

test('a full delivery with no export readback is incomplete rather than verified', async (t) => {
  const source = leafSourceSnapshot(t);
  const audit = await auditDeliveryRoundtrip({ source, targetCapabilities: { supportedEffectTypes: ['AlphaMask', 'DoubleSided'] } });
  assert.equal(audit.statusType, 'IncompleteDelivery');
  assert.equal(audit.codeType, 'ExportReadbackNotExecuted');
  assert.deepEqual(audit.missingStages, ['ExportReadback', 'RuntimeLoad', 'RuntimeObservation']);
  assert.equal(audit.rendererBlameForbidden, true);
  assert.deepEqual(audit.findings, []);
});
