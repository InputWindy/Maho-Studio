// Work order C13 - the half that needs no Blender at all.
//
// Every case here is deterministic: a declaration is expanded, a recorded frame
// is matched, or a result document is audited. The PNGs are fabricated by the
// harness, which is exactly what a negative case needs: a frame whose bytes no
// longer match its record cannot be produced by accident.
//
// No machine path is written into this file.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { after } from 'node:test';

import {
  FAILURE_CODES,
  auditExperimentResult,
  buildExperimentCommand,
  computeFixedConditionsDigest,
  conditionKeyOf,
  executeRenderExperiment,
  expandConditionTable,
  matchExistingFrames,
  validateExistingFrames,
  validateRenderExperimentSpec,
} from '../../../plugins/blender/render/index.mjs';
import {
  createPng,
  digestOfFile,
  removeContainer,
  syntheticFrameRecord,
  temporaryContainer,
} from './harness.mjs';

const container = temporaryContainer('unit');
after(() => removeContainer(container));

const SOURCE_BYTES = Buffer.from('this fixture stands in for a locked .blend revision\n', 'utf8');
const CAMERA_DIGEST = `sha256:${'c'.repeat(64)}`;

function writeSourceFixture(name = 'source.blend') {
  const directory = path.join(container, name.replace(/\.blend$/, ''));
  mkdirSync(directory, { recursive: true });
  const filePath = path.join(directory, name);
  writeFileSync(filePath, SOURCE_BYTES);
  return { filePath, sha256: digestOfFile(filePath) };
}

const sourceFixture = writeSourceFixture();

function baseSpec(overrides = {}) {
  return {
    experimentName: 'unit fixture',
    sourceBlendPath: sourceFixture.filePath,
    expectedSourceSha256: sourceFixture.sha256,
    cameras: [{ name: 'CamFront' }, { name: 'CamSide' }],
    fixedConditions: {
      resolution: { width: 64, height: 48 },
      samples: 4,
      engineType: 'CYCLES',
      deviceType: 'CPU',
      colorManagement: { displayDevice: 'sRGB', viewTransform: 'AgX', exposure: 0, gamma: 1 },
      fileFormat: 'PNG',
    },
    variables: [
      {
        variableId: 'glowA',
        variableType: 'MaterialInputToggle',
        target: { materialName: 'MatGlowA', inputName: 'Emission Strength' },
        levels: [false, true],
      },
      {
        variableId: 'propVisible',
        variableType: 'CollectionVisibility',
        target: { collectionName: 'Props' },
        levels: [false, true],
      },
    ],
    ...overrides,
  };
}

function expectedValueOf(assignment) {
  if (typeof assignment.level !== 'boolean') return assignment.level;
  if (assignment.variableType === 'MaterialInputToggle') return assignment.level ? 1 : 0;
  return assignment.level;
}

function observedFixedConditions(spec) {
  const fixed = spec.fixedConditions;
  return {
    resolution: { width: fixed.resolution.width, height: fixed.resolution.height, percentage: 100 },
    samples: fixed.samples,
    engineType: fixed.engineType,
    deviceType: fixed.deviceType,
    cyclesDevice: 'CPU',
    colorManagement: { ...fixed.colorManagement },
    fileFormat: fixed.fileFormat,
    colorMode: 'RGBA',
    colorDepth: '8',
    compression: 15,
  };
}

/**
 * Build a result document that a careful runner could have produced.
 *
 * Each condition gets a real PNG at the declared resolution and a readback for
 * every assignment, so the auditor's happy path is exercised before the
 * negative cases mutate one field at a time.
 */
function syntheticResult(spec, label) {
  const normalized = validateRenderExperimentSpec(spec);
  const table = expandConditionTable(normalized);
  const fixedConditionsDigest = computeFixedConditionsDigest(normalized.fixedConditions);
  const directory = path.join(container, label);
  mkdirSync(directory, { recursive: true });
  const observed = observedFixedConditions(normalized);
  const conditions = [];
  const frames = [];
  for (const [index, condition] of table.conditions.entries()) {
    const fill = { r: 20 + index * 7, g: 40 + index * 3, b: 60 + index * 5, a: 255 };
    const bytes = createPng({ width: normalized.fixedConditions.resolution.width, height: normalized.fixedConditions.resolution.height, fill });
    const framePath = path.join(directory, `frame-${index}.png`);
    writeFileSync(framePath, bytes);
    const appliedVariables = condition.assignments.map((assignment) => ({
      variableId: assignment.variableId,
      variableType: assignment.variableType,
      target: assignment.target,
      level: assignment.level,
      statusType: 'Applied',
      previousValue: null,
      expectedValue: expectedValueOf(assignment),
      observedValue: expectedValueOf(assignment),
      message: null,
    }));
    const record = syntheticFrameRecord(condition, {
      bytes,
      framePath,
      cameraDigest: CAMERA_DIGEST,
      fixedConditionsDigest,
      sourceSha256: normalized.expectedSourceSha256,
      appliedVariables,
      width: normalized.fixedConditions.resolution.width,
      height: normalized.fixedConditions.resolution.height,
      executionModeType: 'Rendered',
    });
    frames.push(record);
    conditions.push({
      ...record,
      statusType: 'Rendered',
      failureCode: null,
      fixedConditionsObserved: observed,
      sceneSettingsDigest: `sha256:${'s'.repeat(64)}`,
    });
  }
  return {
    experimentSchemaVersion: normalized.experimentSchemaVersion,
    fixedConditionsDigest,
    fixedConditionsObserved: observed,
    sourceBaseline: {
      sourceBlendPath: normalized.sourceBlendPath,
      expectedSha256: normalized.expectedSourceSha256,
      observedSha256Before: normalized.expectedSourceSha256,
      observedSha256After: normalized.expectedSourceSha256,
      bytes: SOURCE_BYTES.length,
      isolatedCopyPath: null,
      isolatedCopySha256: null,
      bytesUnchanged: true,
    },
    cameras: normalized.cameras.map((camera) => ({ name: camera.name, cameraDigest: CAMERA_DIGEST })),
    conditions,
    frames,
    failures: [],
  };
}

// ---------------------------------------------------------------------------------------------
// Declaration and condition table
// ---------------------------------------------------------------------------------------------

test('unit: a declaration is normalised, and a typo is refused instead of guessed', () => {
  const normalized = validateRenderExperimentSpec(baseSpec());
  assert.equal(normalized.experimentSchemaVersion, '1.0.0');
  assert.equal(normalized.variables[0].target.nodeName, 'Principled BSDF');
  assert.equal(normalized.fixedConditions.fileFormat, 'PNG');
  assert.deepEqual(
    normalized.cameras.map((camera) => camera.name),
    ['CamFront', 'CamSide'],
  );

  assert.throws(() => validateRenderExperimentSpec({ ...baseSpec(), extraField: 1 }), /extraField/);
  assert.throws(
    () => validateRenderExperimentSpec(baseSpec({ expectedSourceSha256: 'not-a-digest' })),
    /sha256 digest/,
  );
  assert.throws(
    () => validateRenderExperimentSpec(baseSpec({ cameras: [{ name: 'Cam|Front' }] })),
    /must not contain/,
  );
  assert.throws(
    () =>
      validateRenderExperimentSpec({
        ...baseSpec(),
        fixedConditions: { ...baseSpec().fixedConditions, engineType: 'WORKBENCH', samples: 4 },
      }),
    /WORKBENCH/,
  );
  assert.throws(
    () =>
      validateRenderExperimentSpec({
        ...baseSpec(),
        variables: [
          {
            variableId: 'toggle',
            variableType: 'MaterialInputToggle',
            target: { materialName: 'MatGlowA', inputName: 'Emission Strength' },
            levels: [0, 1],
          },
        ],
      }),
    /boolean/,
  );
  assert.throws(
    () =>
      validateRenderExperimentSpec({
        ...baseSpec(),
        variables: [
          { variableId: 'dup', variableType: 'ObjectVisibility', target: { objectName: 'Cube' }, levels: [false, true] },
          { variableId: 'dup', variableType: 'ObjectVisibility', target: { objectName: 'Cube' }, levels: [false, true] },
        ],
      }),
    /declared twice/,
  );
});

test('unit: the condition table is the cartesian product, sorted by the canonical condition key', () => {
  const table = expandConditionTable(baseSpec());
  assert.equal(table.cameraCount, 2);
  assert.equal(table.variableCount, 2);
  assert.equal(table.conditionCount, 8);
  assert.deepEqual(
    table.levelCounts.map((entry) => entry.levelCount),
    [2, 2],
  );

  const keys = table.conditions.map((condition) => condition.conditionKey);
  assert.deepEqual(keys, [...keys].sort());
  assert.equal(new Set(keys).size, 8);
  assert.equal(keys[0], 'CamFront::glowA=false|propVisible=false');
  assert.equal(keys[7], 'CamSide::glowA=true|propVisible=true');

  const first = table.conditions[0];
  assert.equal(first.assignments.length, 2);
  assert.deepEqual(
    first.assignments.map((assignment) => assignment.level),
    [false, false],
  );
  assert.match(first.conditionDigest, /^sha256:[0-9a-f]{64}$/);

  // Expanding the same declaration twice must enumerate exactly the same table.
  assert.deepEqual(expandConditionTable(baseSpec()).conditions, table.conditions);

  // Three two-level variables are a 2x2x2 = 8 condition experiment on one camera.
  const three = expandConditionTable(
    baseSpec({
      cameras: [{ name: 'Only' }],
      variables: [
        { variableId: 'a', variableType: 'ObjectVisibility', target: { objectName: 'A' }, levels: [false, true] },
        { variableId: 'b', variableType: 'ObjectVisibility', target: { objectName: 'B' }, levels: [false, true] },
        { variableId: 'c', variableType: 'ObjectVisibility', target: { objectName: 'C' }, levels: [false, true] },
      ],
    }),
  );
  assert.equal(three.conditionCount, 8);
  assert.equal(three.conditions[0].conditionKey, 'Only::a=false|b=false|c=false');

  // Zero variables is a legitimate multi camera sweep.
  const sweep = expandConditionTable(baseSpec({ variables: [] }));
  assert.equal(sweep.conditionCount, 2);
  assert.equal(sweep.conditions[0].conditionKey, 'CamFront::baseline');
});

test('unit: a condition key cannot confuse a level with a string that spells it', () => {
  const booleanLevel = conditionKeyOf('Cam', [{ variableId: 'x', level: false }]);
  const stringLevel = conditionKeyOf('Cam', [{ variableId: 'x', level: 'false' }]);
  const numberLevel = conditionKeyOf('Cam', [{ variableId: 'x', level: 0 }]);
  assert.notEqual(booleanLevel, stringLevel);
  assert.notEqual(stringLevel, numberLevel);
  assert.notEqual(booleanLevel, numberLevel);
  assert.equal(conditionKeyOf('Cam', []), 'Cam::baseline');
});

// ---------------------------------------------------------------------------------------------
// Reuse
// ---------------------------------------------------------------------------------------------

test('unit: a recorded frame is reused only when revision, fixed conditions, camera and bytes agree', () => {
  const spec = validateRenderExperimentSpec(baseSpec());
  const table = expandConditionTable(spec);
  const fixedConditionsDigest = computeFixedConditionsDigest(spec.fixedConditions);
  const bytes = createPng({ width: 64, height: 48 });
  const records = table.conditions.map((condition) =>
    syntheticFrameRecord(condition, {
      bytes,
      framePath: path.join(container, 'reuse', `${condition.conditionDigest.slice(7, 19)}.png`),
      cameraDigest: CAMERA_DIGEST,
      fixedConditionsDigest,
      sourceSha256: spec.expectedSourceSha256,
      width: 64,
      height: 48,
    }),
  );

  const allReused = matchExistingFrames({
    conditions: table.conditions,
    existingFrames: records,
    sourceSha256: spec.expectedSourceSha256,
    fixedConditionsDigest,
  });
  assert.equal(allReused.reused.length, 8);
  assert.equal(allReused.missing.length, 0);

  // Two conditions have no record at all: only those two may be rendered.
  const twoMissing = matchExistingFrames({
    conditions: table.conditions,
    existingFrames: records.slice(0, 6),
    sourceSha256: spec.expectedSourceSha256,
    fixedConditionsDigest,
  });
  assert.equal(twoMissing.reused.length, 6);
  assert.deepEqual(
    twoMissing.missing.map((condition) => condition.conditionKey),
    table.conditions.slice(6).map((condition) => condition.conditionKey),
  );

  const wrongSource = matchExistingFrames({
    conditions: table.conditions,
    existingFrames: records,
    sourceSha256: `sha256:${'f'.repeat(64)}`,
    fixedConditionsDigest,
  });
  assert.equal(wrongSource.reused.length, 0);
  assert.equal(wrongSource.missing.length, 8);
  assert.equal(wrongSource.rejections[0].code, 'ExistingFrameSourceMismatch');

  const wrongFixed = matchExistingFrames({
    conditions: table.conditions,
    existingFrames: records,
    sourceSha256: spec.expectedSourceSha256,
    fixedConditionsDigest: `sha256:${'e'.repeat(64)}`,
  });
  assert.equal(wrongFixed.reused.length, 0);
  assert.equal(wrongFixed.rejections[0].code, 'ExistingFrameFixedConditionsMismatch');

  const wrongCamera = matchExistingFrames({
    conditions: table.conditions,
    existingFrames: records.map((record) => ({ ...record, cameraName: 'CamElsewhere' })),
    sourceSha256: spec.expectedSourceSha256,
    fixedConditionsDigest,
  });
  assert.equal(wrongCamera.reused.length, 0);
  assert.equal(wrongCamera.rejections[0].code, 'ExistingFrameCameraMismatch');
});

test('unit: an existing frame record without its evidence is refused', () => {
  const spec = validateRenderExperimentSpec(baseSpec());
  const table = expandConditionTable(spec);
  const record = syntheticFrameRecord(table.conditions[0], {
    bytes: createPng({ width: 64, height: 48 }),
    framePath: path.join(container, 'reuse', 'one.png'),
    cameraDigest: CAMERA_DIGEST,
    fixedConditionsDigest: computeFixedConditionsDigest(spec.fixedConditions),
    sourceSha256: spec.expectedSourceSha256,
    width: 64,
    height: 48,
  });
  assert.equal(validateExistingFrames([record]).length, 1);
  const withoutDigest = { ...record };
  delete withoutDigest.frameSha256;
  assert.throws(() => validateExistingFrames([withoutDigest]), /frameSha256 is required/);
  const badDigest = { ...record, cameraDigest: 'sha256:short' };
  assert.throws(() => validateExistingFrames([badDigest]), /cameraDigest/);
});

// ---------------------------------------------------------------------------------------------
// Auditor: positive and negative
// ---------------------------------------------------------------------------------------------

test('unit: a complete, untampered result audits as Valid', () => {
  const spec = baseSpec();
  const result = syntheticResult(spec, 'audit-valid');
  const audit = auditExperimentResult(result, { spec });
  assert.equal(audit.comparisonValidityType, 'Valid', JSON.stringify(audit.failures, null, 2));
  assert.equal(audit.failures.length, 0);
  assert.ok(audit.checks.some((entry) => entry.code === 'SourceUnchangedAfterRun' && entry.statusType === 'Passed'));
  assert.ok(audit.checks.some((entry) => entry.code === 'FixedConditionsLocked' && entry.statusType === 'Passed'));
});

test('unit: a frame that is missing from disk is MissingFrame and Invalid', () => {
  const spec = baseSpec();
  const result = syntheticResult(spec, 'audit-missing-frame');
  const tampered = structuredClone(result);
  tampered.frames[0].framePath = path.join(container, 'audit-missing-frame', 'never-written.png');
  tampered.conditions[0].framePath = tampered.frames[0].framePath;
  const audit = auditExperimentResult(tampered, { spec });
  assert.equal(audit.comparisonValidityType, 'Invalid');
  assert.ok(audit.failures.some((entry) => entry.code === FAILURE_CODES.missingFrame));
});

test('unit: a frame whose bytes no longer match its record is FrameInvalid and Invalid', () => {
  const spec = baseSpec();
  const result = syntheticResult(spec, 'audit-frame-bytes');
  const tampered = structuredClone(result);
  writeFileSync(tampered.frames[0].framePath, createPng({ width: 64, height: 48, fill: { r: 1, g: 2, b: 3, a: 255 } }));
  const audit = auditExperimentResult(tampered, { spec });
  assert.equal(audit.comparisonValidityType, 'Invalid');
  assert.ok(audit.failures.some((entry) => entry.code === FAILURE_CODES.frameInvalid));
});

test('unit: fixed-condition drift in the frame record is FixedConditionDrift and Invalid', () => {
  const spec = baseSpec();
  const result = syntheticResult(spec, 'audit-drift-frame');
  const tampered = structuredClone(result);
  tampered.frames[0].fixedConditionsDigest = `sha256:${'0'.repeat(64)}`;
  const audit = auditExperimentResult(tampered, { spec });
  assert.equal(audit.comparisonValidityType, 'Invalid');
  assert.ok(
    audit.failures.some((entry) => entry.code === FAILURE_CODES.fixedConditionDrift && entry.detailType === 'FrameFixedConditionsMismatch'),
  );
});

test('unit: the optional look is pinned in both the frame identity and the audited observations', () => {
  const spec = baseSpec({ variables: [] });
  const plain = computeFixedConditionsDigest(spec.fixedConditions);
  assert.equal(validateRenderExperimentSpec(spec).fixedConditions.colorManagement.look, 'None');
  for (const look of ['', ' ', null, 42, ' bad', 'unsafe\nlook']) {
    spec.fixedConditions.colorManagement.look = look;
    assert.throws(() => validateRenderExperimentSpec(spec), { code: 'ExperimentSpecText' });
  }
  spec.fixedConditions.colorManagement.look = 'None';
  assert.equal(computeFixedConditionsDigest(spec.fixedConditions), plain);
  spec.fixedConditions.colorManagement.look = 'Custom display look';
  assert.notEqual(computeFixedConditionsDigest(spec.fixedConditions), plain);
  const result = syntheticResult(spec, 'audit-look');
  assert.equal(auditExperimentResult(result, { spec }).comparisonValidityType, 'Valid');
  const altered = structuredClone(result);
  altered.conditions[0].fixedConditionsObserved = structuredClone(result.fixedConditionsObserved);
  altered.conditions[0].fixedConditionsObserved.colorManagement.look = 'None';
  const drift = auditExperimentResult(altered, { spec });
  assert.equal(drift.comparisonValidityType, 'Invalid');
  assert.ok(drift.failures.some(entry => entry.detailType === 'ConditionFixedConditionsDrift'));
  delete altered.conditions[0].fixedConditionsObserved;
  assert.ok(auditExperimentResult(altered, { spec }).failures.some(entry => entry.code === FAILURE_CODES.fixedConditionObservationMissing));
  delete result.fixedConditionsObserved.colorManagement.look;
  const missing = auditExperimentResult(result, { spec });
  assert.equal(missing.comparisonValidityType, 'Invalid');
  assert.ok(missing.failures.some(entry => entry.subject === 'colorManagement.look'));
});

test('unit: a resolution that is not the declared one is FixedConditionDrift and Invalid', () => {
  const spec = baseSpec();
  const result = syntheticResult(spec, 'audit-drift-observed');
  const tampered = structuredClone(result);
  tampered.fixedConditionsObserved.resolution.width += 1;
  const audit = auditExperimentResult(tampered, { spec });
  assert.equal(audit.comparisonValidityType, 'Invalid');
  assert.ok(
    audit.failures.some((entry) => entry.code === FAILURE_CODES.fixedConditionDrift && entry.detailType === 'FixedConditions'),
  );
  assert.ok(audit.failures.some((entry) => entry.subject === 'resolution.width'));
});

test('unit: a camera summary that is not the locked one is a camera drift', () => {
  const spec = baseSpec();
  const result = syntheticResult(spec, 'audit-camera-drift');
  const tampered = structuredClone(result);
  tampered.frames[0].cameraDigest = `sha256:${'a'.repeat(64)}`;
  const audit = auditExperimentResult(tampered, { spec });
  assert.equal(audit.comparisonValidityType, 'Invalid');
  assert.ok(
    audit.failures.some((entry) => entry.code === FAILURE_CODES.fixedConditionDrift && entry.detailType === 'CameraTransformDrift'),
  );
});

test('unit: a camera the source does not have is CameraNotFound and Invalid', () => {
  const spec = baseSpec({ cameras: [{ name: 'CamFront' }, { name: 'CamGhost' }] });
  const result = syntheticResult(spec, 'audit-camera-missing');
  result.cameras = result.cameras.filter((camera) => camera.name !== 'CamGhost');
  const audit = auditExperimentResult(result, { spec });
  assert.equal(audit.comparisonValidityType, 'Invalid');
  assert.ok(audit.failures.some((entry) => entry.code === FAILURE_CODES.cameraNotFound && entry.subject === 'CamGhost'));
});

test('unit: a variable that did not take effect is VariableNotApplied and Invalid', () => {
  const spec = baseSpec();
  const result = syntheticResult(spec, 'audit-variable');
  const tampered = structuredClone(result);
  tampered.conditions[0].appliedVariables[0].statusType = 'Failed';
  tampered.conditions[0].appliedVariables[0].message = 'the input does not exist on the node';
  const audit = auditExperimentResult(tampered, { spec });
  assert.equal(audit.comparisonValidityType, 'Invalid');
  assert.ok(audit.failures.some((entry) => entry.code === FAILURE_CODES.variableNotApplied));

  const wrongValue = structuredClone(result);
  wrongValue.conditions[1].appliedVariables[0].observedValue = 0.5;
  const secondAudit = auditExperimentResult(wrongValue, { spec });
  assert.equal(secondAudit.comparisonValidityType, 'Invalid');
  assert.ok(secondAudit.failures.some((entry) => entry.code === FAILURE_CODES.variableNotApplied));
});

test('unit: a source that changed during the run is SourceMutated and Invalid', () => {
  const spec = baseSpec();
  const result = syntheticResult(spec, 'audit-source');
  const tampered = structuredClone(result);
  tampered.sourceBaseline.observedSha256After = `sha256:${'b'.repeat(64)}`;
  const audit = auditExperimentResult(tampered, { spec });
  assert.equal(audit.comparisonValidityType, 'Invalid');
  assert.ok(audit.failures.some((entry) => entry.code === FAILURE_CODES.sourceMutated));
});

// ---------------------------------------------------------------------------------------------
// Runner without a tool
// ---------------------------------------------------------------------------------------------

test('unit: a wrong source digest is refused before anything is copied', async () => {
  const outputDirectory = path.join(container, 'refused-wrong-source');
  const result = await executeRenderExperiment({
    spec: baseSpec({ expectedSourceSha256: `sha256:${'d'.repeat(64)}` }),
    outputDirectory,
    environment: {},
  });
  assert.equal(result.statusType, 'Failed');
  assert.equal(result.comparisonValidityType, 'Invalid');
  assert.ok(result.failures.some((entry) => entry.code === FAILURE_CODES.sourceDigestMismatch));
  assert.equal(result.commands.length, 0);
  assert.equal(result.frames.length, 0);
  assert.equal(existsSync(outputDirectory), false, 'a refused experiment leaves no directory behind');
});

test('unit: with no Blender the experiment is Unavailable and fabricates nothing', async () => {
  const outputDirectory = path.join(container, 'refused-no-tool');
  const result = await executeRenderExperiment({ spec: baseSpec(), outputDirectory, environment: {} });
  assert.equal(result.statusType, 'Unavailable');
  assert.equal(result.code, 'ToolMissing');
  assert.equal(result.comparisonValidityType, 'Invalid');
  assert.ok(result.failures.some((entry) => entry.code === FAILURE_CODES.toolMissing));
  assert.equal(result.commands.length, 0, 'no command may be assembled for a tool that does not exist');
  assert.equal(result.renderedCount, 0);
  assert.equal(result.reusedCount, 0);
  assert.equal(result.frames.length, 0);
  assert.equal(existsSync(outputDirectory), false, 'no output directory may be created without a tool');
  assert.equal(result.sourceBaseline.bytesUnchanged, true, 'the source was never opened, and its digest was stable');
});

test('unit: the argument vector is an array, carries the frozen isolation flags and never uses a shell', () => {
  const command = buildExperimentCommand({
    executablePath: path.join(container, 'blender.exe'),
    requestPath: path.join(container, 'request.json'),
    reportPath: path.join(container, 'report.json'),
  });
  assert.equal(command.shell, false);
  assert.ok(Array.isArray(command.argv));
  assert.deepEqual(command.argv.slice(0, 5), ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3']);
  assert.equal(command.argv.filter((entry) => entry === '--disable-autoexec').length, 1);
  assert.equal(command.argv.filter((entry) => entry === '--').length, 1);
  assert.equal(command.argv[command.argv.indexOf('--') + 1], path.join(container, 'request.json'));
  assert.equal(command.argv[command.argv.indexOf('--') + 2], path.join(container, 'report.json'));
  assert.throws(
    () => buildExperimentCommand({ executablePath: 'blender.exe', requestPath: 'request.json', reportPath: 'report.json' }),
    /absolute path/,
  );
});
