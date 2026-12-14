// Work order C15 - the half that needs a real Blender.
//
// The case the work order is about: two part projects that are each acceptable on their own
// are assembled into one `.blend`, and the merged scene blocks the inside of the bend. C11
// builds the parts, C12 assembles them, and this plugin opens the result in its *own*
// Blender process and reports the intrusion; the Node side then re-derives the same answer
// from the triangles that process extracted, and the two answers must agree.
//
// The executable is discovered from the environment at run time, exactly as C11 and C12 do:
//
//   MAHO_BLENDER_BIN / MAHO_BLENDER_DIR    a Blender installation
//   PATH                                   the platform search path
//
// When no Blender is reachable the file still runs an honest case: the inspection answers
// `Unavailable` / `ToolMissing`, starts no process and creates no temporary directory, while
// the pure geometry kernel keeps passing. A suite that silently stops asserting is worse than
// one that fails, so that branch is an assertion, not a skip.
//
// No machine path is written into this file; every location is created at run time under the
// platform temporary directory and removed afterwards.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import {
  INSPECTION_SCRIPT_PATH,
  detectInspectionBlender,
  inspectBlenderAssembly,
  inspectMergedGeometry,
} from '../../../plugins/geometry-inspection/index.mjs';
import { executeBlenderBuild } from '../../../plugins/blender/session/index.mjs';
import { assembleAndVerify, detectAssemblyBlender } from '../../../plugins/blender/assembly/index.mjs';
import { curvedPlatformScene } from './fixtures/scenes.mjs';

const REQUIRED_FLAGS = ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3'];

/** The corridor the fixture also builds, in the same declared frames. */
const CORRIDOR = Object.freeze({
  radius: 6,
  segments: 16,
  arcDegrees: 60,
  width: 3,
  clearanceHeight: 2.4,
  deckLateralHalf: 1.9,
  deckThickness: 0.3,
  wallRecess: 0.35,
  wallThickness: 0.3,
  wallHeight: 0.9,
  copingInnerLateral: 1.0,
  copingOuterLateral: 1.9,
  copingBottom: 0.9,
  copingTop: 1.1,
});

function degrees(value) {
  return (value * Math.PI) / 180;
}

/** The polyline the corridor is built along: the chord vertices of the arc. */
function corridorVertices() {
  const points = [];
  for (let index = 0; index <= CORRIDOR.segments; index += 1) {
    const angle = (CORRIDOR.arcDegrees * index) / CORRIDOR.segments * (Math.PI / 180);
    points.push([CORRIDOR.radius * Math.cos(angle), CORRIDOR.radius * Math.sin(angle), 0]);
  }
  return points;
}

/** One straight box per chord, placed in the chord's own frame. */
function segmentBoxes(prefix, lateralCenter, lateralHalf, bottom, top) {
  const points = corridorVertices();
  const step = degrees(CORRIDOR.arcDegrees / CORRIDOR.segments);
  const chordHalf = CORRIDOR.radius * Math.sin(step / 2);
  const extension = (CORRIDOR.deckLateralHalf) * Math.tan(step / 2) + 0.12;
  const primitives = [];
  for (let index = 0; index < points.length - 1; index += 1) {
    const start = points[index];
    const end = points[index + 1];
    const midAngle = Math.atan2(start[1] + end[1], start[0] + end[0]);
    const chordAngle = midAngle + Math.PI / 2;
    const center = [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2, (bottom + top) / 2];
    // A rotation of `chordAngle` about Z sends local +X along the chord and local +Y
    // towards the arc centre, which is the same "inside of the bend" the route frame calls
    // positive lateral.
    const lateral = [-Math.sin(chordAngle), Math.cos(chordAngle), 0];
    const location = [
      center[0] + lateral[0] * lateralCenter,
      center[1] + lateral[1] * lateralCenter,
      center[2],
    ];
    primitives.push({
      name: `${prefix}${String(index).padStart(2, '0')}`,
      primitiveType: 'cube',
      collection: '构件',
      parameters: { size: 1 },
      location,
      rotationEuler: [0, 0, chordAngle],
      scale: [2 * chordHalf + 2 * extension, 2 * lateralHalf, top - bottom],
    });
  }
  return primitives;
}

function partRecipe(label, primitives) {
  return {
    recipeVersion: '1.0.0',
    sceneName: `部件 ${label}`,
    unit: { unitSystem: 'METRIC', scaleLength: 1.0, upAxis: 'Z', forwardAxis: '-Y' },
    baseline: { baselineType: 'Empty' },
    render: { engineType: 'CYCLES', deviceType: 'CPU', samples: 4 },
    collections: [{ name: '构件', children: [] }],
    primitives,
    materials: [],
  };
}

/**
 * Part A: the walkway. Its deck and its parapet are both legitimate on their own; the
 * parapet is set back from the walkable width, so nothing in this part enters it.
 */
function walkablePartRecipe() {
  const primitives = [
    ...segmentBoxes('Deck', 0, CORRIDOR.deckLateralHalf, -CORRIDOR.deckThickness, 0),
    ...segmentBoxes(
      'ParapetIn',
      CORRIDOR.width / 2 + CORRIDOR.wallRecess + CORRIDOR.wallThickness / 2,
      CORRIDOR.wallThickness / 2,
      0,
      CORRIDOR.wallHeight,
    ),
    ...segmentBoxes(
      'ParapetOut',
      -(CORRIDOR.width / 2 + CORRIDOR.wallRecess + CORRIDOR.wallThickness / 2),
      CORRIDOR.wallThickness / 2,
      0,
      CORRIDOR.wallHeight,
    ),
  ];
  return partRecipe('Walkable', primitives);
}

/**
 * Part B: the coping stone. On its own it is a rail cap; assembled on top of part A it
 * overhangs the inside of the bend by half a metre.
 */
function copingPartRecipe() {
  const primitives = segmentBoxes(
    'Coping',
    (CORRIDOR.copingInnerLateral + CORRIDOR.copingOuterLateral) / 2,
    (CORRIDOR.copingOuterLateral - CORRIDOR.copingInnerLateral) / 2,
    CORRIDOR.copingBottom,
    CORRIDOR.copingTop,
  );
  return partRecipe('Coping', primitives);
}

function temporaryContainer(label) {
  return mkdtempSync(path.join(os.tmpdir(), `maho c15 real ${label} `));
}

function removeContainer(container) {
  if (typeof container !== 'string' || !container.startsWith(os.tmpdir())) {
    throw new Error('refusing to remove a directory outside the temporary root');
  }
  rmSync(container, { recursive: true, force: true });
}

function digestOfFile(filePath) {
  return `sha256:${createHash('sha256').update(readFileSync(filePath)).digest('hex')}`;
}

function classificationFor(objectId, collisionClassType) {
  return { objectId, collisionClassType };
}

function inspectionDocument(objectIds, options = {}) {
  const classifications = [];
  for (const objectId of objectIds) {
    if (objectId.startsWith('Deck')) classifications.push(classificationFor(objectId, 'WalkableSupport'));
    else if (objectId.startsWith('Parapet')) classifications.push(classificationFor(objectId, 'SolidObstacle'));
    else if (objectId.startsWith('Coping') && options.includeCoping !== false) {
      classifications.push(classificationFor(objectId, 'SolidObstacle'));
    }
  }
  return {
    inspectionVersion: '1.0.0',
    inspectionId: options.inspectionId ?? 'real-assembled-corridor',
    unitSystem: 'METRIC',
    lengthUnitType: 'meter',
    scaleLength: options.scaleLength ?? 1,
    upAxis: [0, 0, 1],
    objectClassifications: classifications,
    routes: [
      {
        routeId: 'corridor',
        description: 'the declared centreline of the walkway',
        points: corridorVertices(),
        width: CORRIDOR.width,
        clearanceHeight: CORRIDOR.clearanceHeight,
        sampling: {
          maxSpacing: 0.25,
          minimumSpacing: 0.02,
          maxLateralSpacing: 0.75,
          maxTurnAngle: degrees(5),
          maxSlopeChange: degrees(5),
        },
        tolerances: { supportSearchDepth: 1.0, supportHeightTolerance: 0.02 },
      },
    ],
    interfaces: [],
  };
}

const detection = detectInspectionBlender();

if (detection.statusType === 'Found') {
  const container = temporaryContainer('suite');
  after(() => removeContainer(container));
  const blenderPath = detectAssemblyBlender().binaryPath;

  // Built once: each build is a real process and the parts are read only inputs.
  const walkable = await executeBlenderBuild({
    recipe: walkablePartRecipe(),
    outputDirectory: path.join(container, '可通行部件'),
    outputFileName: 'walkable.blend',
    timeoutMs: 300000,
  });
  assert.equal(walkable.statusType, 'Produced', JSON.stringify(walkable.lossReport?.entries ?? []));
  const coping = await executeBlenderBuild({
    recipe: copingPartRecipe(),
    outputDirectory: path.join(container, '压顶石部件'),
    outputFileName: 'coping.blend',
    timeoutMs: 300000,
  });
  assert.equal(coping.statusType, 'Produced', JSON.stringify(coping.lossReport?.entries ?? []));

  const walkableObjects = walkable.readback.objects
    .filter((entry) => entry.objectType === 'MESH')
    .map((entry) => entry.name);
  const copingObjects = coping.readback.objects.filter((entry) => entry.objectType === 'MESH').map((entry) => entry.name);
  assert.ok(walkableObjects.length > 0 && copingObjects.length > 0);
  assert.equal(walkable.readback.unit.unitSystem, 'METRIC');

  function partDeclaration(part, objects) {
    return {
      partId: part === walkable ? 'Walkable' : 'Coping',
      producerStatusType: 'Sealed',
      blendPath: part.targetPath,
      expectedSha256: part.targetSha256,
      sealDigest: part.targetSha256,
      expectedUnitSystem: 'METRIC',
      expectedScaleLength: 1.0,
      transform: { location: [0, 0, 0], rotationEuler: [0, 0, 0], scale: [1, 1, 1] },
      requiredObjects: objects,
      interfacePorts: [],
      allowDuplicateNames: true,
    };
  }

  const assemblySpec = {
    assemblyVersion: '1.0.0',
    assemblyId: 'assembly-c15-corridor',
    unitSystem: 'METRIC',
    scaleLength: 1.0,
    authorization: {
      grantId: 'grant-c15-corridor',
      allowedPartIds: ['Coping', 'Walkable'],
      protectedPartIds: [],
      allowOverwriteProtected: false,
    },
    parts: [partDeclaration(walkable, walkableObjects), partDeclaration(coping, copingObjects)],
    connections: [],
    protectedParts: [],
  };

  const assembly = await assembleAndVerify({
    spec: assemblySpec,
    outputDirectory: path.join(container, '装配'),
    outputFileName: 'assembly.blend',
    blenderPath,
    timeoutMs: 300000,
  });
  const assemblyDetail =
    assembly.verification === null
      ? `${assembly.code} ${JSON.stringify(assembly.assembly?.findings ?? [])}`
      : JSON.stringify(assembly.verification.findings, null, 2);
  assert.equal(assembly.statusType, 'Verified', assemblyDetail);
  assert.equal(assembly.verification.failedCodes.length, 0);
  const assembledNames = assembly.verification.readback.objects
    .filter((entry) => entry.objectType === 'MESH')
    .map((entry) => entry.name);

  test('real: an explicit Blender binary inspects the assembly without environment discovery', async () => {
    const result = await inspectBlenderAssembly({
      blendPath: assembly.assembly.targetPath,
      inspection: inspectionDocument(assembledNames),
      blenderPath,
      environment: {},
    });
    assert.equal(result.statusType, 'Inspected', JSON.stringify(result.diagnostics));
    assert.equal(result.blender.sourceType, 'Explicit');
    assert.equal(result.blender.binaryPath, path.resolve(blenderPath));
    assert.equal(result.commands.length, 1);
    assert.equal(result.commands[0].exitCode, 0);
    assert.equal(result.crossCheck.statusType, 'Agreed');
    assert.ok(result.blender.extraction.triangleCount > 0);
  });

  test('real: a bad explicit path cannot select the available Blender through the environment', async () => {
    const result = await inspectBlenderAssembly({
      blendPath: assembly.assembly.targetPath,
      inspection: inspectionDocument(assembledNames),
      blenderPath: path.join(container, 'missing', path.basename(blenderPath)),
      environment: { MAHO_BLENDER_BIN: blenderPath, PATH: path.dirname(blenderPath) },
    });
    assert.equal(result.statusType, 'Unavailable');
    assert.equal(result.code, 'ToolMissing');
    assert.equal(result.blender.sourceType, 'Explicit');
    assert.equal(result.blender.binaryPath, null);
    assert.deepEqual(result.commands, []);
    assert.equal(result.crossCheck.statusType, 'NotRun');
  });

  test('real: the inspection process is started with the isolation flags and writes a readable result', async () => {
    const blendSha256 = digestOfFile(assembly.assembly.targetPath);
    const document = inspectionDocument(assembledNames);
    const inspection = await inspectBlenderAssembly({
      blendPath: assembly.assembly.targetPath,
      inspection: document,
      timeoutMs: 300000,
    });

    assert.equal(inspection.statusType, 'Inspected', JSON.stringify(inspection.diagnostics, null, 2));
    assert.equal(inspection.code, null);
    assert.equal(inspection.commands.length, 1);
    const command = inspection.commands[0];
    assert.equal(command.shell, false);
    assert.deepEqual(command.argv.slice(0, 5), REQUIRED_FLAGS);
    assert.equal(command.argv.filter((entry) => entry === '--disable-autoexec').length, 1);
    assert.equal(command.exitCode, 0);
    // The project is opened before the script, so the script inspects the project itself.
    assert.equal(command.argv[command.argv.indexOf('--python') - 1], assembly.assembly.targetPath);
    assert.equal(command.argv[command.argv.indexOf('--python') + 1], INSPECTION_SCRIPT_PATH);

    // The project was read, not written: its bytes are the ones C12 saved.
    assert.equal(inspection.blendSha256, blendSha256);
    assert.equal(digestOfFile(assembly.assembly.targetPath), blendSha256);

    // Both sides really did the measurement: the extraction carries the triangles and the
    // Node verification re-derived the answer from them.
    assert.ok(inspection.blender.extraction.triangleCount > 0);
    assert.equal(inspection.blender.extraction.meshObjectCount, assembledNames.length);
    assert.match(String(inspection.blender.version), /^4\.\d+\.\d+/);
    assert.equal(inspection.crossCheck.statusType, 'Agreed', JSON.stringify(inspection.crossCheck.differences, null, 2));
    assert.deepEqual(inspection.crossCheck.differences, []);
    assert.equal(inspection.verification.counts.sampleCount, inspection.blenderResult.counts.sampleCount);
    assert.equal(inspection.verification.counts.slabCount, inspection.blenderResult.counts.slabCount);
    assert.equal(inspection.verification.counts.volumeIntrusionHits, inspection.blenderResult.counts.volumeIntrusionHits);

    // Every object was classified explicitly: nothing was left unknown.
    assert.deepEqual(inspection.verification.coverageReport.unclassifiedObjects, []);
    assert.deepEqual(inspection.verification.coverageReport.missingClassificationTargets, []);
    assert.equal(inspection.verification.coverageReport.completeCoverage, true);
  });

  test('real: the assembled scene blocks the inside of the bend while the centreline stays clear', async () => {
    const document = inspectionDocument(assembledNames);
    const inspection = await inspectBlenderAssembly({
      blendPath: assembly.assembly.targetPath,
      inspection: document,
      timeoutMs: 300000,
    });
    assert.equal(inspection.statusType, 'Inspected');
    assert.equal(inspection.crossCheck.statusType, 'Agreed');

    // Both sides agree that the middle of the path is clear...
    assert.equal(inspection.verification.counts.centerlineHits, 0);
    assert.equal(inspection.blenderResult.counts.centerlineHits, 0);
    // ...and that the full width is not, which is the whole reason the two tiers exist.
    assert.equal(inspection.verdictType, 'Fail');
    assert.ok(inspection.verification.counts.volumeIntrusionHits > 0);

    const intrusion = inspection.verification.affectedObjects.find((entry) => entry.objectId.startsWith('Coping'));
    assert.ok(intrusion !== undefined, JSON.stringify(inspection.verification.affectedObjects, null, 2));
    // Half a metre of overhang, measured from the inside wall of the walkable volume.
    assert.ok(
      intrusion.maximumPenetrationDepth.meters > 0.48 && intrusion.maximumPenetrationDepth.meters < 0.52,
      `depth ${intrusion.maximumPenetrationDepth.meters}`,
    );
    // The intrusion is on the inside of the bend: the inside is the side the arc centre is
    // on, so the lateral offset is positive and reaches one metre from the centreline.
    const hit = inspection.verification.fullVolumeIntersection.hits.find((entry) => entry.objectId.startsWith('Coping'));
    assert.ok(hit !== undefined, 'the coping is the object that intrudes');
    assert.ok(hit.lateralOffset.meters > 0);
    assert.ok(Math.abs(hit.lateralOffset.meters - 1.0) < 0.02, `lateral ${hit.lateralOffset.meters}`);
    assert.ok(hit.height.meters > 0.8 && hit.height.meters < 1.2, `height ${hit.height.meters}`);
    assert.ok(hit.arcLength.meters > 0 && hit.arcLength.meters < 10);
    // The depth is a metre value in the declared unit as well.
    assert.equal(hit.penetrationDepth.unitType, 'meter');

    const finding = inspection.verification.findings.find((entry) => entry.objectId.startsWith('Coping'));
    assert.ok(finding !== undefined);
    assert.equal(finding.codeType, 'ClearanceIntrusion');
    assert.equal(finding.detailType, 'Volume');
    assert.equal(finding.severityType, 'Error');
  });

  test('real: the walkway part is acceptable on its own, which is why the merge had to be inspected', async () => {
    const document = inspectionDocument(walkableObjects, { includeCoping: false, inspectionId: 'walkable-alone' });
    const inspection = await inspectBlenderAssembly({
      blendPath: walkable.targetPath,
      inspection: document,
      timeoutMs: 300000,
    });
    assert.equal(inspection.statusType, 'Inspected', JSON.stringify(inspection.diagnostics, null, 2));
    assert.equal(inspection.crossCheck.statusType, 'Agreed');
    // Nothing of this part enters the walkable width: the parapet is set back past the
    // corner overhang a bent parapet would otherwise produce.
    assert.equal(inspection.verification.counts.volumeIntrusionHits, 0);
    assert.equal(inspection.verification.counts.centerlineHits, 0);
    assert.equal(inspection.verification.counts.supportGapHits, 0);
    assert.equal(inspection.verdictType, 'Pass', JSON.stringify(inspection.verification.findings, null, 2));
  });
} else {
  test('real: with no reachable Blender the inspection reports the missing tool and starts nothing', async () => {
    assert.equal(detection.statusType, 'Missing');
    assert.equal(detection.code, 'ToolMissing');
    assert.equal(detection.binaryPath, null);
    assert.equal(detection.diagnostics[0].code, 'ToolMissing');
    assert.equal(detectInspectionBlender({ environment: {} }).statusType, 'Missing');
    assert.equal(detectInspectionBlender({ environment: { MAHO_BLENDER_DIR: os.tmpdir() } }).code, 'ToolMissing');

    const container = temporaryContainer('no-tool');
    try {
      const blendPath = path.join(container, '装配.blend');
      mkdirSync(path.dirname(blendPath), { recursive: true });
      writeFileSync(blendPath, Buffer.from('placeholder project bytes\n', 'utf8'));
      const document = inspectionDocument(['Deck00', 'ParapetIn00']);
      const inspection = await inspectBlenderAssembly({ blendPath, inspection: document, environment: {} });

      assert.equal(inspection.statusType, 'Unavailable');
      assert.equal(inspection.code, 'ToolMissing');
      assert.equal(inspection.commands.length, 0, 'no command may be assembled for a tool that does not exist');
      assert.equal(inspection.extraction, null);
      assert.equal(inspection.blenderResult, null);
      assert.equal(inspection.verification, null);
      assert.equal(inspection.verdictType, null);
      assert.equal(inspection.crossCheck.statusType, 'NotRun');
      assert.equal(inspection.diagnostics[0].code, 'ToolMissing');

      // A document that carries its own triangles would let the declaration disagree with
      // the project, so the project entry point refuses it outright.
      await assert.rejects(
        () =>
          inspectBlenderAssembly({
            blendPath,
            inspection: { ...document, objects: [{ objectId: 'Deck00', triangles: [[[0, 0, 0], [1, 0, 0], [0, 1, 0]]] }] },
            environment: {},
          }),
        (error) => error.code === 'InspectionObjectsNotAllowed',
      );
      await assert.rejects(
        () => inspectBlenderAssembly({ blendPath: path.join(container, 'missing.blend'), inspection: document, environment: {} }),
        (error) => error.code === 'InspectionSchema',
      );

      // The pure geometry half keeps answering: the same defect the assembled project would
      // show is found without a Blender, so the suite is not silently empty.
      const kernelResult = inspectMergedGeometry(curvedPlatformScene());
      assert.equal(kernelResult.verdictType, 'Fail');
      assert.equal(kernelResult.counts.centerlineHits, 0);
      assert.ok(kernelResult.counts.volumeIntrusionHits > 0);
    } finally {
      removeContainer(container);
    }
  });
}

test('real: the extraction script is part of the delivered plugin', () => {
  assert.equal(existsSync(INSPECTION_SCRIPT_PATH), true);
  const text = readFileSync(INSPECTION_SCRIPT_PATH, 'utf8');
  // The script must be able to run without handing the project's own scripts to Blender.
  assert.match(text, /evaluated_depsgraph_get/);
  assert.match(text, /mathutils\.bvhtree/);
  assert.match(text, /MAHO_INSPECT_DONE/);
});
