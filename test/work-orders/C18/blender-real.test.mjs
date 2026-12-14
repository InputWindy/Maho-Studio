// Work order C18 - the half that requires a real Blender.
//
// The executable is discovered from the environment at run time:
//
//   MAHO_BLENDER_BIN          an absolute Blender executable
//   MAHO_BLENDER_DIR          an installation directory
//   MAHO_PROBE_EXTRA_PATHS    the discovery layer's extra search path
//   PATH                      the platform search path
//
// With a reachable Blender the file builds a real `.blend` project through the
// C11 native project builder (a target crate, a camera aimed at it and a wall
// between the two), then asks the C18 Blender port to measure coverage inside
// that project. Every number asserted here comes from the Blender process's own
// BVHTree ray casts: the first hit object, its distance, the per-sample occlusion
// verdict and the reachability of a proposed viewpoint.
//
// When no Blender is reachable, this file still runs one honest case: discovery
// must answer `ToolMissing`, the measurement must answer `Unavailable`, and no
// process, directory or verdict may be fabricated. That fallback is an assertion,
// not a skip, because a suite that silently stops asserting is worse than one
// that fails.
//
// No machine path is written into this file.

import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import test, { after } from 'node:test';

import { executeBlenderBuild } from '../../../plugins/blender/session/index.mjs';
import {
  MEASUREMENT_SCRIPT_FILE_NAME,
  detectBlenderBinary,
  measureBlenderCoverage,
  normalizeVector,
  proposeCoverageCandidates,
  sampleSurfacePoints,
  sha256File,
  subtract,
} from '../../../plugins/visual-review/coverage/index.mjs';
import {
  boxTriangles,
  cameraPose,
  candidateCamera,
  coveragePolicy,
  coverageRequest,
  observation,
  rayPlaneDistance,
  removeContainer,
  targetDeclaration,
  temporaryContainer,
} from './geometry_fixtures.mjs';

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const RESOLUTION = { width: 96, height: 72 };

// One scene, described once. The same numbers feed the C11 recipe, the declared
// target surface samples and the analytic cross-check, so the measured project
// and the geometry the pure kernel reasons about are the same geometry.
const TARGET_OBJECT = 'TargetCrate';
const WALL_OBJECT = 'EntryWall';
const BLOCKED_CAMERA = 'CamBlocked';
const TARGET_CENTER = [0, 0, 1];
const TARGET_HALF_EXTENTS = [1, 1, 1];
const WALL_CENTER = [0, -4, 2];
// A one metre cube scaled to 3 x 0.1 x 3: a three metre wide, three metre tall
// wall that is 4.05 m from the camera's start and spans the whole line of sight.
const WALL_HALF_EXTENTS = [1.5, 0.05, 1.5];
const BLOCKED_LOCATION = [0, -8, 3];
const SIDE_LOCATION = [8, 0, 3];
const CAMERA_OPTICS = {
  lensMm: 35,
  sensorWidthMm: 36,
  sensorFitType: 'AUTO',
  clipStart: 0.1,
  clipEnd: 500,
};

const targetTriangles = boxTriangles({
  objectName: TARGET_OBJECT,
  center: TARGET_CENTER,
  halfExtents: TARGET_HALF_EXTENTS,
});
const wallTriangles = boxTriangles({
  objectName: WALL_OBJECT,
  center: WALL_CENTER,
  halfExtents: WALL_HALF_EXTENTS,
});
const sceneTriangles = [...targetTriangles, ...wallTriangles];

// The probed points are declared instead of being re-derived inside Blender, so
// the pure kernel and the Blender process cast rays at exactly the same points.
// The rays, the first hits, the distances and the occlusion verdicts are still
// measured by Blender; only the sample set is shared, which is what makes the
// two paths comparable at equality rather than "approximately".
const surfaceSamples = sampleSurfacePoints(targetTriangles, 64);

function temporarySceneDirectory(container) {
  // A space and a Chinese segment, every time: the argument vector must never
  // depend on shell quoting.
  return path.join(container, '场景 工程', '遮挡 校验');
}

/**
 * The Euler angles (XYZ, radians) of a Blender camera whose -Z axis looks from
 * `location` at `lookAtPoint`, with `worldUp` as the roll reference.
 *
 * Blender's camera looks down local -Z with +Y up, so the rotation matrix is
 * [right, up, backward] and `R = Rz * Ry * Rx` is inverted here rather than
 * guessed: a wrong angle would silently point the camera at nothing.
 */
function eulerXyzForLookAt(location, lookAtPoint, worldUp = [0, 0, 1]) {
  const cross = (left, right) => [
    left[1] * right[2] - left[2] * right[1],
    left[2] * right[0] - left[0] * right[2],
    left[0] * right[1] - left[1] * right[0],
  ];
  const backward = normalizeVector(subtract(location, lookAtPoint));
  const right = normalizeVector(cross(worldUp, backward));
  const up = cross(backward, right);
  const r20 = right[2];
  if (Math.abs(r20) < 0.9999999) {
    return [Math.atan2(up[2], backward[2]), Math.asin(-r20), Math.atan2(up[0], right[0])];
  }
  return [Math.atan2(-backward[1], up[1]), Math.asin(-r20), 0];
}

function sceneRecipe() {
  return {
    recipeVersion: '1.0.0',
    sceneName: 'C18 Coverage Scene',
    unit: { unitSystem: 'METRIC', scaleLength: 1, upAxis: 'Z', forwardAxis: '-Y' },
    baseline: { baselineType: 'Empty' },
    render: { engineType: 'BLENDER_EEVEE_NEXT', deviceType: 'CPU', samples: 4 },
    collections: [{ name: 'Coverage', children: [] }],
    primitives: [
      {
        name: TARGET_OBJECT,
        primitiveType: 'cube',
        collection: 'Coverage',
        parameters: { size: 2 },
        location: TARGET_CENTER,
      },
      {
        name: WALL_OBJECT,
        primitiveType: 'cube',
        collection: 'Coverage',
        parameters: { size: 1 },
        location: WALL_CENTER,
        scale: [3, 0.1, 3],
      },
    ],
    cameras: [
      {
        name: BLOCKED_CAMERA,
        collection: 'Coverage',
        location: BLOCKED_LOCATION,
        rotationEuler: eulerXyzForLookAt(BLOCKED_LOCATION, TARGET_CENTER),
        ...CAMERA_OPTICS,
      },
    ],
  };
}

function scenePolicy() {
  return coveragePolicy({
    minimumObservationCount: 2,
    minimumAngularSeparationDegrees: 30,
    minimumVisibleRatio: 0.1,
    minimumUsableViewVisibleRatio: 0.05,
    maximumUsableViewOccludedRatio: 0.25,
    minimumScreenFraction: 0.02,
  });
}

function sceneTarget() {
  return targetDeclaration({
    objectName: TARGET_OBJECT,
    requiredVisibleRatio: 0.1,
    requiredViewDirectionTypes: ['Front'],
    surfaceSamples: surfaceSamples.map((sample) => ({ point: sample.point, normal: sample.normal })),
  });
}

function sceneRequest({ sceneRevisionDigest, observations = [] }) {
  return coverageRequest({
    sceneRevisionDigest,
    targets: [sceneTarget()],
    observations,
    coveragePolicy: scenePolicy(),
    candidateCamera: candidateCamera(),
  });
}

function cameraObservation(observationId, sceneRevisionDigest, overrides = {}) {
  return observation({
    observationId,
    cameraName: BLOCKED_CAMERA,
    frameSceneRevisionDigest: sceneRevisionDigest,
    resolution: RESOLUTION,
    ...overrides,
  });
}

function blockedObservations(sceneRevisionDigest, otherRevision) {
  return [
    cameraObservation('obs-arrival', sceneRevisionDigest, { arrivalEventSucceeded: true }),
    observation({
      observationId: 'obs-side',
      cameraPose: cameraPose({ location: SIDE_LOCATION, lookAtPoint: TARGET_CENTER }),
      frameSceneRevisionDigest: sceneRevisionDigest,
      resolution: RESOLUTION,
    }),
    // A frame recorded against any other revision is evidence about that
    // revision only. It may never be counted towards this scene.
    cameraObservation('obs-stale', otherRevision, { arrivalEventSucceeded: true }),
  ];
}

const detection = detectBlenderBinary();

if (detection.statusType === 'Found') {
  const blenderPath = detection.binaryPath;
  const container = temporaryContainer('real');
  const otherRevision = `sha256:${'0'.repeat(64)}`;
  let scenePromise = null;

  after(() => removeContainer(container));

  /**
   * Build the project once and inventory it once. The inventory pass is the only
   * way to learn the scene revision digest: the measurement process hashes the
   * real scene, and the test then uses that digest to bind observations to it.
   */
  async function ensureScene() {
    if (scenePromise === null) {
      scenePromise = (async () => {
        const outputDirectory = temporarySceneDirectory(container);
        const built = await executeBlenderBuild({
          recipe: sceneRecipe(),
          outputDirectory,
          blenderPath,
          timeoutMs: 300000,
        });
        assert.equal(
          built.statusType,
          'Produced',
          `the scene could not be built: ${JSON.stringify(built.lossReport?.entries ?? built.diagnostics ?? [])}`,
        );
        assert.equal(built.verification.statusType, 'Verified');
        const objectNames = built.readback.objects.map((entry) => entry.name).sort();
        assert.deepEqual(objectNames, [BLOCKED_CAMERA, WALL_OBJECT, TARGET_OBJECT].sort());
        const camera = built.readback.cameras.find((entry) => entry.name === BLOCKED_CAMERA);
        assert.ok(camera !== undefined, 'the scene must contain the aimed camera');
        for (let axis = 0; axis < 3; axis += 1) {
          assert.ok(Math.abs(camera.location[axis] - BLOCKED_LOCATION[axis]) <= 1e-6);
        }
        assert.equal(camera.lensMm, CAMERA_OPTICS.lensMm);
        assert.equal(camera.sensorWidthMm, CAMERA_OPTICS.sensorWidthMm);
        assert.equal(camera.clipStart, CAMERA_OPTICS.clipStart);
        assert.equal(camera.clipEnd, CAMERA_OPTICS.clipEnd);

        const blendPath = built.targetPath;
        const inventory = await measureBlenderCoverage({
          request: sceneRequest({ sceneRevisionDigest: null }),
          blendPath,
          timeoutMs: 600000,
        });
        assert.equal(inventory.measurementStatusType, 'Measured', JSON.stringify(inventory.failures));
        assert.equal(inventory.code, 'CoverageMeasured');
        assert.match(inventory.sceneRevisionDigest, DIGEST_PATTERN);
        assert.notEqual(inventory.sceneRevisionDigest, otherRevision);
        assert.match(inventory.blenderVersion, /^4\.\d+\.\d+/);
        const inventoryTarget = inventory.targets[0];
        assert.equal(inventoryTarget.triangleCount, 12, 'a cube is twelve triangles');
        // The geometry Blender measured is the geometry the samples and the
        // analytic wall distances assume; a different box would move both.
        for (let axis = 0; axis < 3; axis += 1) {
          assert.ok(Math.abs(inventoryTarget.bounds.min[axis] - (TARGET_CENTER[axis] - TARGET_HALF_EXTENTS[axis])) <= 1e-6);
          assert.ok(Math.abs(inventoryTarget.bounds.max[axis] - (TARGET_CENTER[axis] + TARGET_HALF_EXTENTS[axis])) <= 1e-6);
        }
        return { blendPath, sceneRevisionDigest: inventory.sceneRevisionDigest, blenderVersion: inventory.blenderVersion };
      })();
    }
    return scenePromise;
  }

  test('real: a wall between the route camera and the target is measured, named and never discounted by the arrival event', async () => {
    const scene = await ensureScene();
    const request = sceneRequest({
      sceneRevisionDigest: scene.sceneRevisionDigest,
      observations: blockedObservations(scene.sceneRevisionDigest, otherRevision),
    });
    const measurement = await measureBlenderCoverage({ request, blendPath: scene.blendPath, timeoutMs: 600000 });

    assert.equal(measurement.measurementModeType, 'BlenderProcess');
    assert.equal(measurement.measurementStatusType, 'Measured', JSON.stringify(measurement.failures));
    assert.equal(measurement.code, 'CoverageMeasured');
    assert.equal(measurement.sceneRevisionDigest, scene.sceneRevisionDigest);
    assert.equal(measurement.blenderVersion, scene.blenderVersion);
    assert.equal(measurement.minimumObservationCount, 2);
    assert.equal(measurement.validObservationCount, 2);
    assert.equal(measurement.staleObservationCount, 1);

    // The process port ran exactly the two isolated Blender processes, and the
    // measured file is byte identical before and after the measurement.
    assert.deepEqual(measurement.commands.map((command) => command.roleType), ['Inventory', 'Measure']);
    assert.equal(measurement.processResults.length, 2);
    for (const command of measurement.commands) {
      assert.equal(command.shell, false);
      assert.deepEqual(command.argv.slice(0, 5), [
        '--background',
        '--factory-startup',
        '--disable-autoexec',
        '--python-exit-code',
        '3',
      ]);
      assert.ok(command.argv.includes('--python'));
      // The script is passed as one absolute argv element, never as a shell word.
      const scriptArgument = command.argv[command.argv.indexOf('--python') + 1];
      assert.ok(typeof scriptArgument === 'string' && path.isAbsolute(scriptArgument));
      assert.equal(path.basename(scriptArgument), MEASUREMENT_SCRIPT_FILE_NAME);
    }
    for (const processResult of measurement.processResults) {
      assert.equal(processResult.exitCode, 0, processResult.stderrTail);
      assert.equal(processResult.timedOut, false);
    }
    assert.equal(measurement.sourceBaseline.bytesUnchanged, true);
    assert.equal(measurement.sourceBaseline.sha256Before, measurement.sourceBaseline.sha256After);
    assert.equal(await sha256File(scene.blendPath), measurement.sourceBaseline.sha256Before);

    assert.equal(measurement.targets.length, 1);
    const target = measurement.targets[0];
    assert.equal(target.objectName, TARGET_OBJECT);
    assert.equal(target.triangleCount, 12);
    assert.equal(target.sampleCount, 64);
    // The arrival event claims success, yet the measured verdict is Occluded:
    // the frame exists and the camera did reach the point, but the target is
    // behind a wall, which is exactly what an arrival event cannot prove.
    assert.equal(target.coverageStatusType, 'Occluded');
    assert.notEqual(target.coverageStatusType, 'Covered');
    assert.ok(target.uncoveredRegionTypes.includes('OccludedRegion'));
    assert.ok(target.uncoveredRegionTypes.includes('FrontHemisphereUncovered'));
    assert.ok(target.uncoveredRegionTypes.includes('InsufficientViewCount'));
    assert.equal(target.distinctViewCount, 1, 'a blocked arrival contributes no independent view');

    const arrivalCoverage = target.observationCoverages.find((entry) => entry.observationId === 'obs-arrival');
    assert.ok(arrivalCoverage !== undefined);
    assert.equal(arrivalCoverage.arrivalEventSucceeded, true);
    assert.equal(arrivalCoverage.visibleSampleCount, 0);
    assert.equal(arrivalCoverage.occludedSampleCount, 64);
    assert.equal(arrivalCoverage.occludedRatio, 1);
    assert.equal(arrivalCoverage.usableView, false);
    assert.equal(arrivalCoverage.usableViewType, 'InsufficientVisibility');
    assert.deepEqual(arrivalCoverage.viewDirectionTypes, ['Front']);

    // The same project seen from a declared side pose is not occluded, so the
    // wall only removed the front view rather than hiding the target entirely.
    const sideCoverage = target.observationCoverages.find((entry) => entry.observationId === 'obs-side');
    assert.ok(sideCoverage !== undefined);
    assert.equal(sideCoverage.occludedSampleCount, 0);
    assert.ok(sideCoverage.visibleSampleCount > 0);
    assert.equal(sideCoverage.usableView, true);
    // Every visible sample in the whole measurement came from this side pose; the
    // blocked arrival contributed none, so the front hemisphere stays uncovered.
    assert.equal(target.visibleSampleCount, sideCoverage.visibleSampleCount);
    assert.equal(target.selfOccludedSampleCount, sideCoverage.selfOccludedSampleCount);
    const sideObservation = measurement.observations.find((entry) => entry.observationId === 'obs-side');
    assert.equal(sideObservation.poseSourceType, 'Declared', 'a pose the caller declared is measured, not trusted');

    // The measured camera pose is the pose the recipe aimed, read back through
    // Blender's world matrix rather than trusted from the request.
    const arrivalObservation = measurement.observations.find((entry) => entry.observationId === 'obs-arrival');
    assert.equal(arrivalObservation.poseSourceType, 'Measured');
    for (let axis = 0; axis < 3; axis += 1) {
      assert.ok(Math.abs(arrivalObservation.cameraPose.location[axis] - BLOCKED_LOCATION[axis]) <= 1e-5);
    }
    const aimed = normalizeVector(
      subtract(arrivalObservation.cameraPose.lookAtPoint, arrivalObservation.cameraPose.location),
    );
    const expectedForward = normalizeVector(subtract(TARGET_CENTER, BLOCKED_LOCATION));
    for (let axis = 0; axis < 3; axis += 1) {
      assert.ok(Math.abs(aimed[axis] - expectedForward[axis]) <= 1e-6);
    }

    // The blocker is named, and every reported first hit distance equals the one
    // plane intersection a reader can compute by hand: the wall front face is
    // perpendicular to Y at WALL_CENTER.y - halfDepth.
    const occlusion = target.occlusions.find((entry) => entry.firstHitObject === WALL_OBJECT);
    assert.ok(occlusion !== undefined, JSON.stringify(target.occlusions));
    assert.equal(occlusion.observationId, 'obs-arrival');
    assert.equal(occlusion.occludedSampleCount, 64);
    assert.equal(occlusion.occludedRatio, 1);
    assert.ok(occlusion.firstHitDistance < occlusion.targetDistance);
    const wallPlaneY = WALL_CENTER[1] - WALL_HALF_EXTENTS[1];
    assert.ok(occlusion.nearestSamples.length > 0);
    for (const nearest of occlusion.nearestSamples) {
      const sample = surfaceSamples[nearest.sampleIndex];
      const analytic = rayPlaneDistance(BLOCKED_LOCATION, sample.point, [0, wallPlaneY, 0], [0, 1, 0]);
      assert.ok(
        Math.abs(nearest.firstHitDistance - analytic) <= 1e-4,
        `sample ${nearest.sampleIndex}: measured ${nearest.firstHitDistance} m, analytic ${analytic} m`,
      );
      assert.ok(nearest.targetDistance > analytic, 'the target is behind the wall along this ray');
    }
    const nearestAnalytic = Math.min(
      ...occlusion.nearestSamples.map((nearest) =>
        rayPlaneDistance(BLOCKED_LOCATION, surfaceSamples[nearest.sampleIndex].point, [0, wallPlaneY, 0], [0, 1, 0]),
      ),
    );
    assert.ok(Math.abs(occlusion.firstHitDistance - nearestAnalytic) <= 1e-4);

    // A stale frame is rejected as evidence and recorded as a check, never
    // silently dropped and never counted towards this revision.
    const stale = measurement.observations.find((entry) => entry.observationId === 'obs-stale');
    assert.equal(stale.observationStatusType, 'StaleSceneRevision');
    assert.ok(measurement.failures.some((entry) => entry.code === 'StaleSceneRevision'));
    assert.ok(measurement.checks.some((entry) => entry.code === 'ObservationRejectedStaleSceneRevision'));
  });

  test('real: a proposed viewpoint really reaches the target unoccluded in the measured project', async () => {
    const scene = await ensureScene();
    const request = sceneRequest({
      sceneRevisionDigest: scene.sceneRevisionDigest,
      observations: blockedObservations(scene.sceneRevisionDigest, otherRevision),
    });
    const measurement = await measureBlenderCoverage({ request, blendPath: scene.blendPath, timeoutMs: 600000 });
    assert.equal(measurement.targets[0].coverageStatusType, 'Occluded');

    const proposals = proposeCoverageCandidates({ request, measurement, triangles: sceneTriangles });
    assert.equal(proposals.statusType, 'Proposed');
    assert.equal(proposals.authorizationStatusType, 'RequiresHostApproval');
    assert.equal(proposals.rendersTriggered, 0, 'a proposal never renders');
    assert.equal(proposals.sceneRevisionDigest, scene.sceneRevisionDigest);
    assert.ok(proposals.proposals.length > 0, JSON.stringify(proposals.warnings));
    for (const proposal of proposals.proposals) {
      assert.equal(proposal.authorizationStatusType, 'RequiresHostApproval');
    }

    // The blocker was measured, so the proposer must answer it with a pose it
    // already proved unoccluded with the same kernel.
    const candidate = proposals.proposals.find(
      (proposal) =>
        proposal.reasonType === 'OcclusionAvoidance' &&
        proposal.predictedUnoccluded === true &&
        proposal.predictedCoveredDirectionTypes.includes('Front'),
    );
    assert.ok(candidate !== undefined, `no unoccluded front candidate: ${JSON.stringify(proposals.warnings)}`);
    assert.deepEqual(candidate.predictedOcclusions, []);
    assert.ok(candidate.predictedVisibleSampleCount > 0);
    assert.equal(candidate.authorizationStatusType, 'RequiresHostApproval');

    // Independent verification against the real scene: the proposed pose is fed
    // back as a declared pose and Blender casts the rays again.
    const verificationRequest = sceneRequest({
      sceneRevisionDigest: scene.sceneRevisionDigest,
      observations: [
        cameraObservation('obs-arrival', scene.sceneRevisionDigest, { arrivalEventSucceeded: true }),
        observation({
          observationId: 'obs-candidate',
          cameraPose: candidate.cameraPose,
          frameSceneRevisionDigest: scene.sceneRevisionDigest,
          resolution: RESOLUTION,
        }),
      ],
    });
    const verification = await measureBlenderCoverage({
      request: verificationRequest,
      blendPath: scene.blendPath,
      timeoutMs: 600000,
    });
    assert.equal(verification.measurementStatusType, 'Measured', JSON.stringify(verification.failures));
    assert.equal(verification.validObservationCount, 2);
    const verifiedTarget = verification.targets[0];
    const verified = verifiedTarget.observationCoverages.find((entry) => entry.observationId === 'obs-candidate');
    assert.ok(verified !== undefined);
    assert.equal(verified.occludedSampleCount, 0, 'the proposed viewpoint must be unoccluded in the real scene');
    assert.equal(verified.visibleSampleCount, candidate.predictedVisibleSampleCount);
    assert.equal(verified.visibleRatio, candidate.predictedVisibleRatio);
    assert.equal(
      verified.selfOccludedSampleCount + verified.visibleSampleCount + verified.outsideFrustumSampleCount,
      64,
      'every ray either sees the target, is blocked by the target itself, or leaves the frame',
    );
    assert.deepEqual(verified.viewDirectionTypes, candidate.predictedCoveredDirectionTypes);
    assert.equal(verified.usableView, true);
    // Two observations exist, but the arrival frame is still blocked, so the
    // target is not "Covered" on the strength of a supplementary proposal.
    assert.notEqual(verifiedTarget.coverageStatusType, 'Covered');
  });
} else {
  test('real: with no reachable Blender the coverage port reports the missing tool honestly', async () => {
    assert.equal(detection.statusType, 'Missing');
    assert.equal(detection.code, 'ToolMissing');
    assert.equal(detection.binaryPath, null);
    assert.equal(detection.diagnostics[0].code, 'ToolMissing');
    assert.deepEqual(
      detection.searchedSourceTypes.includes('PathEnvironment'),
      true,
      'PATH is always searched and reported',
    );
    // Discovery with an empty environment stays Missing on every host, so this
    // assertion holds even where a Blender is installed but not exported.
    assert.equal(detectBlenderBinary({ environment: {} }).statusType, 'Missing');

    const container = temporaryContainer('no-tool');
    try {
      const blendPath = path.join(container, '缺 工具.blend');
      const measurement = await measureBlenderCoverage({
        request: sceneRequest({ sceneRevisionDigest: null }),
        blendPath,
        environment: {},
        timeoutMs: 120000,
      });
      assert.equal(measurement.measurementModeType, 'BlenderProcess');
      assert.equal(measurement.measurementStatusType, 'Unavailable');
      assert.equal(measurement.code, 'ToolMissing');
      assert.equal(measurement.coverageStatusType, 'Uncovered');
      assert.equal(measurement.blenderVersion, null);
      assert.deepEqual(measurement.targets, []);
      assert.deepEqual(measurement.commands, [], 'no command may be assembled for a tool that does not exist');
      assert.deepEqual(measurement.processResults, [], 'no process may be started without a tool');
      assert.equal(measurement.failures.length, 1);
      assert.equal(measurement.failures[0].code, 'ToolMissing');
      assert.equal(measurement.failures[0].subject, 'blender');
      // The isolated environment offered no source at all, so nothing was even
      // searched; the real environment's PATH search was asserted above.
      assert.deepEqual(measurement.searchedSourceTypes, []);
      assert.deepEqual(readdirSync(container), [], 'no measurement workspace may be created without a tool');
    } finally {
      removeContainer(container);
    }
  });
}
