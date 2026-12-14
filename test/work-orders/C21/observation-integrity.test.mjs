// Work order C21 — negative case 2: what may not be blamed, and what may not be cited.
//
// Two rules are asserted here, and they are the ones an audit is most likely to get
// wrong in a way that flatters the delivery:
//
//   1. When the runtime was not observed, nothing may be attributed to the renderer.
//      Not "probably the renderer", not a warning, not an empty finding with a note: no
//      finding may carry `RuntimeRendererObservationDiff`, and `rendererBlameForbidden`
//      is true on every such answer.
//
//   2. A runtime observation must cite its own frame. Citing a frame whose digest is
//      the approved source frame is the one way to make every comparison agree with the
//      source for free, so it is rejected outright — the audit says
//      `SourceFrameMasqueradingAsRuntime` and stops.

import assert from 'node:assert/strict';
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
  sourceFrameDigest,
  sourceFrames,
  writeContainer,
} from './fixtures.mjs';

const RENDERER = 'RuntimeRendererObservationDiff';

async function harness(t) {
  const source = { ...leafSourceSnapshot(t), frames: sourceFrames('source-view-a') };
  const { path } = writeContainer(t, 'integrity', buildLeafGlb({ extras: CONVERTED_AXES_EXTRAS }).bytes);
  const readback = await readbackExportedGlb({ glbPath: path });
  assert.equal(readback.statusType, 'Observed');
  return { source, stage: readback.stage };
}

test('with no observation, nothing may be attributed to the renderer', async (t) => {
  const { source, stage } = await harness(t);
  const lossyLoad = loadSnapshotFrom(stage, { omitNodePaths: ['Fence/Post'] });
  const audit = await auditDeliveryRoundtrip({
    source,
    exportReadback: stage,
    runtimeLoad: lossyLoad,
    targetCapabilities: capableTarget(),
    requiredEffects: source.requiredEffects,
  });

  assert.equal(audit.statusType, 'LossAttributed');
  assert.equal(audit.rendererBlameForbidden, true);
  assert.equal(audit.observationIntegrity.statusType, 'NotApplicable');
  assert.deepEqual(audit.missingStages, ['RuntimeObservation']);
  assert.equal(audit.findings.length > 0, true);
  for (const finding of audit.findings) {
    assert.notEqual(finding.attributionType, RENDERER, finding.message);
    assert.notEqual(finding.rootCauseAttributionType, RENDERER, finding.message);
  }
  assert.equal(audit.attribution.attributionType, 'LoaderAdapterLoss');
  assert.equal(audit.attribution.rendererBlameForbidden, true);
  // The rule is stated in the answer, not left to the reader.
  assert.equal(audit.warnings.some((entry) => entry.codeType === 'RendererBlameForbidden'), true);
  assert.equal(audit.codeTypes.includes('SourceFrameMasqueradingAsRuntime'), false);
});

test('with neither runtime stage executed, the renderer is still not blamed', async (t) => {
  const { source } = await harness(t);
  const { path } = writeContainer(
    t,
    'no-runtime',
    buildLeafGlb({ alphaModeType: 'Opaque', extras: CONVERTED_AXES_EXTRAS }).bytes,
  );
  const audit = await auditDeliveryRoundtrip({
    source,
    exportReadback: { glbPath: path },
    targetCapabilities: capableTarget(),
    requiredEffects: source.requiredEffects,
  });
  assert.equal(audit.attribution.attributionType, 'ExportCompilerLoss');
  assert.equal(audit.rendererBlameForbidden, true);
  assert.deepEqual(audit.missingStages, ['RuntimeLoad', 'RuntimeObservation']);
  assert.equal(audit.findings.every((finding) => finding.attributionType !== RENDERER), true);
});

test('a frame whose digest is the source frame is rejected as a masquerade', async (t) => {
  const { source, stage } = await harness(t);
  const load = loadSnapshotFrom(stage);
  const masquerading = observationSnapshot(load, {
    digest: sourceFrameDigest('source-view-a'),
    frameLabel: 'runtime-looks-like-source',
  });
  const audit = await auditDeliveryRoundtrip({
    source,
    exportReadback: stage,
    runtimeLoad: load,
    runtimeObservation: masquerading,
    targetCapabilities: capableTarget(),
    requiredEffects: source.requiredEffects,
  });

  assert.equal(audit.statusType, 'RejectedSourceFrameMasqueradingAsRuntime');
  assert.equal(audit.codeType, 'SourceFrameMasqueradingAsRuntime');
  assert.equal(audit.observationIntegrity.statusType, 'Rejected');
  assert.equal(audit.observationIntegrity.codeType, 'SourceFrameMasqueradingAsRuntime');
  assert.deepEqual(audit.findings.map((entry) => entry.codeType), ['SourceFrameMasqueradingAsRuntime']);
  const [finding] = audit.findings;
  assert.equal(finding.severityType, 'Error');
  assert.equal(finding.attributionType, null, 'a rejected observation is not a stage difference');
  assert.deepEqual(finding.detail.masqueradingFrameIds, ['runtime-looks-like-source']);
  assert.deepEqual(finding.detail.masqueradingDigests, [sourceFrameDigest('source-view-a')]);

  // Nothing downstream is compared, and nobody is blamed: the evidence was not admissible.
  assert.deepEqual(audit.pairs, []);
  assert.equal(audit.attribution.attributionType, null);
  assert.equal(audit.rendererBlameForbidden, true);
  assert.equal(audit.attribution.note.includes('rejected'), true);
  assert.deepEqual(audit.diagnostics.map((entry) => entry.codeType), ['SourceFrameMasqueradingAsRuntime']);
});

test('an observation with no frame at all is unbound, not accepted', async (t) => {
  const { source, stage } = await harness(t);
  const load = loadSnapshotFrom(stage);
  const unbound = observationSnapshot(load, { includeFrames: false });
  const audit = await auditDeliveryRoundtrip({
    source,
    exportReadback: stage,
    runtimeLoad: load,
    runtimeObservation: unbound,
    targetCapabilities: capableTarget(),
    requiredEffects: source.requiredEffects,
  });
  assert.equal(audit.statusType, 'RejectedRuntimeObservationUnbound');
  assert.equal(audit.codeType, 'RuntimeObservationUnbound');
  assert.deepEqual(audit.findings.map((entry) => entry.codeType), ['RuntimeObservationUnbound']);
  assert.equal(audit.findings[0].attributionType, null);
  assert.equal(audit.rendererBlameForbidden, true);
});

test('a frame declared with the source role does not count as a runtime observation', async (t) => {
  const { source, stage } = await harness(t);
  const load = loadSnapshotFrom(stage);
  const selfDeclared = observationSnapshot(load, { frameLabel: 'sneaky-source-frame' });
  selfDeclared.frames[0].roleType = 'Source';
  selfDeclared.frames[0].digest = sourceFrameDigest('source-view-a');
  const audit = await auditDeliveryRoundtrip({
    source,
    exportReadback: stage,
    runtimeLoad: load,
    runtimeObservation: selfDeclared,
    targetCapabilities: capableTarget(),
    requiredEffects: source.requiredEffects,
  });
  assert.equal(audit.statusType, 'RejectedRuntimeObservationUnbound');
  assert.equal(audit.codeType, 'RuntimeObservationUnbound');
  assert.equal(audit.findings[0].detail.declaredFrameRoleTypes.includes('Source'), true);
  assert.equal(audit.rendererBlameForbidden, true);
});

test('a bound observation keeps a loader loss attributed to the loader', async (t) => {
  const { source, stage } = await harness(t);
  const lossyLoad = loadSnapshotFrom(stage, { omitNodePaths: ['Fence/Post'] });
  const bound = observationSnapshot(lossyLoad);
  const audit = await auditDeliveryRoundtrip({
    source,
    exportReadback: stage,
    runtimeLoad: lossyLoad,
    runtimeObservation: bound,
    targetCapabilities: capableTarget(),
    requiredEffects: source.requiredEffects,
  });
  assert.equal(audit.statusType, 'LossAttributed');
  assert.equal(audit.observationIntegrity.statusType, 'Bound');
  assert.equal(audit.attribution.attributionType, 'LoaderAdapterLoss');
  assert.equal(audit.rendererBlameForbidden, false);
  assert.equal(audit.findings.every((finding) => finding.attributionType !== RENDERER), true);
});
