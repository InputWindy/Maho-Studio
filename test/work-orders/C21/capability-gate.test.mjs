// Work order C21 — negative case 1: a target that lacks a required effect.
//
// The source declares `VolumetricLighting` as a required presentation semantic; the
// target declares `StaticOpaqueSurface` and nothing else. The only acceptable answer is
// a suspension with a structured gap. Anything else — an opaque card where the volume
// was, an "approximation note" in a log, a warning that lets the delivery through — is
// the silent substitution this gate exists to prevent.
//
// The audit result is asserted to contain no comparison at all: the gate runs before any
// stage pair, so there is no finding that could be mistaken for a described loss.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CapabilityGateError,
  checkTargetCapabilities,
} from '../../../plugins/asset-compiler/roundtrip/capability_gate.mjs';
import {
  auditDeliveryRoundtrip,
} from '../../../plugins/asset-compiler/roundtrip/index.mjs';
import {
  CONVERTED_AXES_EXTRAS,
  buildLeafGlb,
  capableTarget,
  leafSourceSnapshot,
  opaqueOnlyTarget,
  writeContainer,
} from './fixtures.mjs';

const IDENTITY = Object.freeze({ translation: [0, 0, 0], rotationQuaternion: [0, 0, 0, 1], scale: [1, 1, 1] });

/** The approved leaf source, plus a volume light that the leaf container never carried. */
function volumetricSource(t) {
  const source = leafSourceSnapshot(t);
  source.effectTypes = ['VolumetricLighting'];
  source.hierarchy = [
    ...source.hierarchy,
    { nodePath: 'GodRay', objectType: 'Light', transform: { ...IDENTITY } },
  ];
  source.requiredEffects = ['VolumetricLighting', 'AlphaMask', 'DoubleSided'];
  return source;
}

test('a missing required effect suspends the delivery before any comparison happens', async (t) => {
  const source = volumetricSource(t);
  const { path } = writeContainer(t, 'capability-gap', buildLeafGlb({ extras: CONVERTED_AXES_EXTRAS }).bytes);
  const audit = await auditDeliveryRoundtrip({
    source,
    // A real, already lossy export is present on purpose: the gate must stop the audit
    // before this asset is compared against anything.
    exportReadback: { glbPath: path },
    targetCapabilities: opaqueOnlyTarget(),
    requiredEffects: source.requiredEffects,
  });

  assert.equal(audit.statusType, 'SuspendedMissingTargetCapability');
  assert.equal(audit.codeType, 'SuspendedMissingTargetCapability');
  assert.deepEqual(audit.findings, []);
  assert.deepEqual(audit.pairs, []);
  assert.equal(audit.counts.errorCount, 0);
  assert.equal(audit.rendererBlameForbidden, true);
  assert.equal(audit.attribution.attributionType, null);

  const gate = audit.capabilityGate;
  assert.equal(gate.statusType, 'SuspendedMissingTargetCapability');
  assert.deepEqual(gate.missingEffectTypes, ['VolumetricLighting', 'AlphaMask', 'DoubleSided']);
  assert.deepEqual(gate.supportedEffectTypes, ['StaticOpaqueSurface']);
  assert.deepEqual(gate.requiredEffectTypes, ['VolumetricLighting', 'AlphaMask', 'DoubleSided']);
  assert.equal(gate.substitutionAppliedType, 'None');

  const gap = gate.capabilityGap;
  assert.equal(gap.statusType, 'CapabilityGap');
  assert.deepEqual(gap.missingEffectTypes, ['VolumetricLighting', 'AlphaMask', 'DoubleSided']);
  assert.equal(gap.guidanceType, 'ProvideTargetCapability');
  assert.equal(gap.substitutionAppliedType, 'None');
  assert.equal(gap.approximationAcceptedType, 'NotAccepted');
  assert.deepEqual(gap.prohibitedSubstitutionTypes, [
    'OpaqueGeometrySubstitution',
    'ApproximateMaterialSubstitution',
    'EffectOmission',
  ]);
  assert.equal(gap.recoveryRuleType, 'ProvideCapabilityThenRematchUnchangedInputs');
  assert.equal(gap.message.includes('VolumetricLighting'), true);

  // The export stage was executed and is still named as such; it simply was not used as
  // evidence, which is a different fact from "the export was not read".
  const byStage = Object.fromEntries(audit.stageStatuses.map((entry) => [entry.stageType, entry]));
  assert.equal(byStage.ExportReadback.stageStatusType, 'Executed');
  assert.equal(audit.diagnostics.at(-1).codeType, 'SuspendedMissingTargetCapability');
});

test('the gate is satisfied when every required effect is supported', () => {
  const gate = checkTargetCapabilities({
    requiredEffects: ['AlphaMask', 'DoubleSided'],
    targetCapabilities: capableTarget(),
  });
  assert.equal(gate.statusType, 'Satisfied');
  assert.equal(gate.capabilityGap, null);
  assert.deepEqual(gate.missingEffectTypes, []);
  assert.equal(gate.substitutionAppliedType, 'None');
});

test('an approximation the target offers is recorded but does not unblock the gate', () => {
  const gate = checkTargetCapabilities({
    requiredEffects: ['VolumetricLighting'],
    targetCapabilities: {
      ...opaqueOnlyTarget(),
      approximatedEffectTypes: { VolumetricLighting: 'AdditiveSprite' },
    },
  });
  assert.equal(gate.statusType, 'SuspendedMissingTargetCapability');
  assert.deepEqual(gate.availableApproximations, [
    { effectType: 'VolumetricLighting', approximationType: 'AdditiveSprite' },
  ]);
  assert.equal(gate.capabilityGap.guidanceType, 'RequiresHumanDecisionOnApproximation');
  assert.equal(gate.capabilityGap.approximationAcceptedType, 'NotAccepted');
  assert.equal(gate.capabilityGap.substitutionAppliedType, 'None');
});

test('an optional effect that is absent does not suspend anything', () => {
  const gate = checkTargetCapabilities({
    requiredEffects: [{ effectType: 'VolumetricLighting', required: false, declaredBy: 'lighting-look' }],
    targetCapabilities: opaqueOnlyTarget(),
  });
  assert.equal(gate.statusType, 'Satisfied');
  assert.deepEqual(gate.missingEffectTypes, []);
  assert.deepEqual(gate.missingOptionalEffectTypes, ['VolumetricLighting']);
  assert.deepEqual(gate.optionalEffectTypes, ['VolumetricLighting']);
});

test('an unnamed target gets the guidance to hand over another target', () => {
  const gate = checkTargetCapabilities({
    requiredEffects: ['SubsurfaceScattering'],
    targetCapabilities: { supportedEffectTypes: ['StaticOpaqueSurface'] },
  });
  assert.equal(gate.statusType, 'SuspendedMissingTargetCapability');
  assert.equal(gate.capabilityGap.guidanceType, 'ProvideAnotherTarget');
});

test('a malformed capability declaration is a programming error, not a quiet pass', () => {
  assert.throws(
    () => checkTargetCapabilities({ requiredEffects: ['AlphaMask'], targetCapabilities: null }),
    (error) => error instanceof CapabilityGateError && error.codeType === 'TargetCapabilitiesShape',
  );
  assert.throws(
    () => checkTargetCapabilities({ requiredEffects: 'AlphaMask', targetCapabilities: capableTarget() }),
    (error) => error instanceof CapabilityGateError && error.codeType === 'RequiredEffectsShape',
  );
  assert.throws(
    () => checkTargetCapabilities({ requiredEffects: [''], targetCapabilities: capableTarget() }),
    (error) => error instanceof CapabilityGateError && error.codeType === 'CapabilityName',
  );
});
