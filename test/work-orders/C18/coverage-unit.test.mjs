// Work order C18 - coverage and occlusion measurement, the half that runs on
// plain geometry.
//
// Every positive case is a scene a reader can rebuild by hand: an axis aligned
// box, a camera pose, and (where it matters) a planar occluder whose crossing
// distance can be computed with one division. Every negative case is the failure
// the work order names: an arrival event over a blocker, a frame from another
// revision, a single image.
//
// No machine path is written into this file; temporary directories are created by
// the operating system.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FAILURE_CODES,
  add,
  buildBvh,
  createCameraBasis,
  cross,
  distance,
  frustumCorners,
  measureObservationCoverage,
  multiply,
  normalizeVector,
  pointInFrustum,
  proposeCoverageCandidates,
  raycastBruteForce,
  raycastBvh,
  sampleSurfacePoints,
  subtract,
} from '../../../plugins/visual-review/coverage/index.mjs';
import {
  boxTriangles,
  cameraPose,
  candidateCamera,
  coveragePolicy,
  coverageRequest,
  distanceBetween,
  geometryDigest,
  observation,
  quadTriangles,
  rayPlaneDistance,
  targetDeclaration,
} from './geometry_fixtures.mjs';

const RESOLUTION = { width: 96, height: 72 };
const TARGET_CENTER = [0, 0, 1];
const TARGET_HALF_EXTENTS = [1, 1, 1];

const targetTriangles = boxTriangles({
  objectName: 'TargetBox',
  center: TARGET_CENTER,
  halfExtents: TARGET_HALF_EXTENTS,
});
const baselineScene = [...targetTriangles];
const baselineDigest = geometryDigest(baselineScene);

const frontPose = cameraPose({ location: [0, -8, 3], lookAtPoint: TARGET_CENTER });
const sidePose = cameraPose({ location: [8, 0, 3], lookAtPoint: TARGET_CENTER });
const backPose = cameraPose({ location: [0, 8, 3], lookAtPoint: TARGET_CENTER });

const ROUTE = {
  routeId: 'route-gallery',
  controlPoints: [
    { controlPointType: 'Entry', point: [0, -9, 3] },
    { controlPointType: 'Turn', point: [-7, -4, 3] },
    { controlPointType: 'Approach', point: [-4, 5, 3] },
    { controlPointType: 'Arrival', point: [4, 7, 3] },
  ],
};

function basePolicy(overrides = {}) {
  return coveragePolicy({
    minimumObservationCount: 2,
    minimumAngularSeparationDegrees: 30,
    minimumVisibleRatio: 0.6,
    minimumUsableViewVisibleRatio: 0.15,
    maximumUsableViewOccludedRatio: 0.25,
    ...overrides,
  });
}

function requestFor({ observations, sceneDigest = baselineDigest, route = null, policy = basePolicy(), targets = [targetDeclaration()] }) {
  return coverageRequest({
    sceneRevisionDigest: sceneDigest,
    targets,
    route,
    observations,
    coveragePolicy: policy,
    candidateCamera: candidateCamera(),
  });
}

function observing(observationId, pose, digest, overrides = {}) {
  return observation({
    observationId,
    cameraPose: pose,
    frameSceneRevisionDigest: digest,
    resolution: RESOLUTION,
    ...overrides,
  });
}

function targetReport(measurement) {
  assert.equal(measurement.targets.length, 1);
  return measurement.targets[0];
}

function samplePoints() {
  return sampleSurfacePoints(targetTriangles, 64).map((sample) => sample.point);
}

/** Analytic distance from a camera to the planar occluder along every sample ray. */
function wallDistances(origin, planePoint, planeNormal) {
  return samplePoints().map((point) => rayPlaneDistance(origin, point, planePoint, planeNormal));
}

/**
 * A planar blocker between a camera and the target.
 *
 * The plane is perpendicular to the line of sight and sized well beyond the
 * target's angular extent, so *every* sample ray crosses it. That is what makes
 * the measured first-hit distance comparable with one plane intersection.
 */
function blockerFor(origin) {
  const directionToTarget = normalizeVector(subtract(TARGET_CENTER, origin));
  const length = distanceBetween(origin, TARGET_CENTER);
  const planePoint = add(origin, multiply(directionToTarget, length * 0.4));
  const tangent = normalizeVector([directionToTarget[1], -directionToTarget[0], 0]);
  const bitangent = normalizeVector([
    directionToTarget[1] * tangent[2] - directionToTarget[2] * tangent[1],
    directionToTarget[2] * tangent[0] - directionToTarget[0] * tangent[2],
    directionToTarget[0] * tangent[1] - directionToTarget[1] * tangent[0],
  ]);
  const half = 6;
  const corners = [
    add(add(planePoint, multiply(tangent, half)), multiply(bitangent, -half)),
    add(add(planePoint, multiply(tangent, -half)), multiply(bitangent, -half)),
    add(add(planePoint, multiply(tangent, -half)), multiply(bitangent, half)),
    add(add(planePoint, multiply(tangent, half)), multiply(bitangent, half)),
  ];
  return {
    objectName: 'EntryWall',
    planePoint,
    planeNormal: directionToTarget,
    triangles: quadTriangles({ objectName: 'EntryWall', corners }),
  };
}

// ---------------------------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------------------------

test('surface sampling is deterministic and every sample lies on a target triangle', () => {
  const first = sampleSurfacePoints(targetTriangles, 64);
  const second = sampleSurfacePoints(targetTriangles, 64);
  assert.equal(first.length, 64);
  assert.deepEqual(first, second);

  for (const sample of first) {
    const triangle = targetTriangles[sample.triangleIndex];
    const point = sample.point;
    const area = (firstCorner, secondCorner, thirdCorner) =>
      0.5 * Math.hypot(...cross(subtract(secondCorner, firstCorner), subtract(thirdCorner, firstCorner)));
    const total = area(triangle.a, triangle.b, triangle.c);
    const firstPart = area(triangle.a, triangle.b, point);
    const secondPart = area(triangle.b, triangle.c, point);
    const thirdPart = area(triangle.c, triangle.a, point);
    assert.ok(Math.abs(total - (firstPart + secondPart + thirdPart)) <= 1e-9 * Math.max(1, Math.abs(total)));
    assert.ok(firstPart >= 0 && secondPart >= 0 && thirdPart >= 0);
    const normalLength = Math.hypot(...sample.normal);
    assert.ok(Math.abs(normalLength - 1) <= 1e-12);
  }
});

test('the BVH first hit equals the brute force first hit on deterministic rays', () => {
  const scene = [...targetTriangles];
  const blocker = blockerFor(frontPose.location);
  scene.push(...blocker.triangles);
  const bvh = buildBvh(scene);
  const origins = [
    frontPose.location,
    sidePose.location,
    backPose.location,
    [-6, -6, 8],
  ];
  let seed = 20261214;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  let compared = 0;
  for (const origin of origins) {
    for (let index = 0; index < 500; index += 1) {
      const point = [random() * 8 - 4, random() * 8 - 4, random() * 5 - 1];
      const delta = subtract(point, origin);
      const distance = Math.hypot(...delta);
      if (distance <= 0) continue;
      const direction = multiply(delta, 1 / distance);
      const accelerated = raycastBvh(bvh, origin, direction, distance);
      const brute = raycastBruteForce(scene, origin, direction, distance);
      assert.deepEqual(accelerated, brute);
      compared += 1;
    }
  }
  assert.ok(compared >= 2000);
});

test('camera optics and the perspective frustum follow the declared numbers', () => {
  const camera = createCameraBasis(frontPose, RESOLUTION);
  const expectedTanX = 18 / 35;
  const expectedTanY = expectedTanX / (96 / 72);
  assert.ok(Math.abs(camera.tanX - expectedTanX) <= 1e-12);
  assert.ok(Math.abs(camera.tanY - expectedTanY) <= 1e-12);
  assert.ok(Math.abs(camera.horizontalFovDegrees - 2 * (Math.atan(expectedTanX) * 180) / Math.PI) <= 1e-9);

  const corners = frustumCorners(camera);
  assert.equal(corners.length, 8);
  for (const corner of corners) assert.equal(pointInFrustum(camera, corner).inside, true);

  // The camera basis and the declared clip distances define the test points. A
  // sample is placed at a known depth along the view axis and a known offset on
  // the image plane, so each rejection names exactly one plane and cannot drift
  // away from the optics the pose declares.
  assert.equal(camera.near, frontPose.clipStart);
  assert.equal(camera.far, frontPose.clipEnd);
  const inView = (depth, horizontal = 0, vertical = 0) =>
    add(
      add(add(camera.position, multiply(camera.forward, depth)), multiply(camera.right, horizontal)),
      multiply(camera.up, vertical),
    );

  assert.equal(pointInFrustum(camera, TARGET_CENTER).inside, true);
  // The clip planes are inclusive: a point exactly on the near or far plane is
  // inside the frustum. Only a real distance beyond them is rejected, which is
  // what the tiny relative epsilon in the kernel absorbs round-off for.
  assert.equal(pointInFrustum(camera, inView(camera.near)).inside, true);
  assert.equal(pointInFrustum(camera, inView(camera.far)).inside, true);

  assert.equal(pointInFrustum(camera, inView(-1)).frustumReasonType, 'BehindNearPlane');
  assert.equal(pointInFrustum(camera, inView(camera.far + 1)).frustumReasonType, 'BeyondFarPlane');
  assert.equal(pointInFrustum(camera, inView(10, 10, 0)).frustumReasonType, 'OutsideHorizontalPlane');
  assert.equal(pointInFrustum(camera, inView(10, 0, 10)).frustumReasonType, 'OutsideVerticalPlane');
  // A point past the far plane but also off axis is still rejected by the far
  // distance first: "outside the picture" never masquerades as "behind a wall".
  assert.equal(pointInFrustum(camera, inView(camera.far + 1, 500, 500)).frustumReasonType, 'BeyondFarPlane');
});

test('the schema refuses a policy that could accept a single image', () => {
  const request = requestFor({ observations: [] });
  const single = { ...request, coveragePolicy: { ...request.coveragePolicy, forbidSingleImageCoverage: false } };
  assert.throws(() => measureObservationCoverage(single, { triangles: baselineScene }), /forbidSingleImageCoverage/);

  const oneView = { ...request, coveragePolicy: { ...request.coveragePolicy, minimumObservationCount: 1 } };
  assert.throws(() => measureObservationCoverage(oneView, { triangles: baselineScene }), /minimumObservationCount/);

  const unknown = { ...request, unexpectedField: true };
  assert.throws(() => measureObservationCoverage(unknown, { triangles: baselineScene }), /unexpectedField/);

  const duplicate = {
    ...request,
    observations: [
      observing('obs-one', frontPose, baselineDigest),
      observing('obs-one', sidePose, baselineDigest),
    ],
  };
  assert.throws(() => measureObservationCoverage(duplicate, { triangles: baselineScene }), /repeats observationId/);
});

// ---------------------------------------------------------------------------------------------
// Positive case 1: a moved entry with a new blocker, and the proposal that clears it
// ---------------------------------------------------------------------------------------------

test('positive: a moved entry behind a new blocker is measured, named and answered by an unoccluded candidate', () => {
  // 1a. The baseline route: only the entry frame exists, so nothing is covered.
  const singleEntry = requestFor({
    observations: [observing('obs-entry', cameraPose({ location: [0, -9, 3], lookAtPoint: TARGET_CENTER }), baselineDigest)],
    route: ROUTE,
  });
  const singleMeasurement = measureObservationCoverage(singleEntry, { triangles: baselineScene });
  assert.equal(targetReport(singleMeasurement).coverageStatusType, 'PartiallyCovered');

  // 1b. A route proposes at every control point it can actually see from, and the
  // curvature at the turn is measured from the polyline, not declared.
  const routeProposals = proposeCoverageCandidates({
    request: singleEntry,
    measurement: singleMeasurement,
    triangles: baselineScene,
  });
  const reasons = routeProposals.proposals.map((proposal) => proposal.reasonType);
  for (const reasonType of ['EntryShift', 'CurvatureTurn', 'Approach', 'Arrival']) {
    assert.ok(reasons.includes(reasonType), `missing route proposal ${reasonType}: ${reasons.join(', ')}`);
  }
  const turn = routeProposals.proposals.find((proposal) => proposal.reasonType === 'CurvatureTurn');
  assert.equal(turn.routeContext.controlPointType, 'Turn');
  assert.equal(turn.routeContext.controlPointIndex, 1);
  assert.ok(turn.routeContext.turnAngleRadians > 0.1, 'the turn has a measured, non-zero curvature');
  for (const proposal of routeProposals.proposals) {
    assert.equal(proposal.authorizationStatusType, 'RequiresHostApproval');
    assert.ok(proposal.predictedVisibleSampleCount > 0);
  }
  assert.equal(routeProposals.rendersTriggered, 0);

  // 1c. The approved baseline: entry, side and back frames cover the target.
  const baselineRequest = requestFor({
    observations: [
      observing('obs-front', frontPose, baselineDigest),
      observing('obs-side', sidePose, baselineDigest),
      observing('obs-back', backPose, baselineDigest),
    ],
    route: ROUTE,
  });
  const baselineMeasurement = measureObservationCoverage(baselineRequest, { triangles: baselineScene });
  const baselineTarget = targetReport(baselineMeasurement);
  assert.equal(baselineTarget.coverageStatusType, 'Covered');
  assert.deepEqual(baselineTarget.uncoveredDirectionTypes, []);
  assert.ok(baselineTarget.visibleRatio >= baselineTarget.requiredVisibleRatio);

  // 1d. The entry moves and a wall is added on the new line of sight. The route
  // changes, so the scene revision changes, and the observations are re-recorded.
  const movedEntry = [-8, -8, 3];
  const movedPose = cameraPose({ location: movedEntry, lookAtPoint: TARGET_CENTER });
  const blocker = blockerFor(movedEntry);
  const revisedScene = [...targetTriangles, ...blocker.triangles];
  const revisedDigest = geometryDigest(revisedScene);
  assert.notEqual(revisedDigest, baselineDigest);

  const movedRoute = {
    routeId: ROUTE.routeId,
    controlPoints: [
      { controlPointType: 'Entry', point: movedEntry },
      ...ROUTE.controlPoints.slice(1),
    ],
  };
  const revisedRequest = requestFor({
    sceneDigest: revisedDigest,
    route: movedRoute,
    observations: [
      observing('obs-entry', movedPose, revisedDigest, { arrivalEventSucceeded: true }),
      observing('obs-side', sidePose, revisedDigest),
      observing('obs-back', backPose, revisedDigest),
    ],
  });
  const revisedMeasurement = measureObservationCoverage(revisedRequest, { triangles: revisedScene });
  const revisedTarget = targetReport(revisedMeasurement);

  assert.equal(revisedTarget.coverageStatusType, 'Occluded');
  assert.ok(revisedTarget.uncoveredDirectionTypes.includes('Front'));
  assert.ok(revisedTarget.uncoveredRegionTypes.includes('OccludedRegion'));
  assert.ok(revisedTarget.uncoveredRegionTypes.includes('FrontHemisphereUncovered'));

  const entryCoverage = revisedTarget.observationCoverages.find((entry) => entry.observationId === 'obs-entry');
  assert.equal(entryCoverage.visibleSampleCount, 0);
  assert.equal(entryCoverage.occludedRatio, 1);
  assert.notEqual(entryCoverage.usableViewType, 'Usable');

  // The blocker is named, and the first hit distance is exactly where the plane is.
  const occlusion = revisedTarget.occlusions.find((entry) => entry.firstHitObject === blocker.objectName);
  assert.ok(occlusion !== undefined, 'the occlusion must name EntryWall');
  const analytic = wallDistances(movedEntry, blocker.planePoint, blocker.planeNormal);
  assert.ok(Math.abs(occlusion.firstHitDistance - Math.min(...analytic)) <= 1e-9);
  assert.equal(occlusion.occludedSampleCount, 64);
  assert.equal(occlusion.occludedRatio, 1);
  for (const nearest of occlusion.nearestSamples) {
    assert.ok(Math.abs(nearest.firstHitDistance - analytic[nearest.sampleIndex]) <= 1e-9);
  }

  // 1e. The proposal has to avoid the blocker, and it is only a proposal.
  const proposals = proposeCoverageCandidates({
    request: revisedRequest,
    measurement: revisedMeasurement,
    triangles: revisedScene,
  });
  const avoidance = proposals.proposals.filter((proposal) => proposal.reasonType === 'OcclusionAvoidance');
  assert.ok(avoidance.length > 0, JSON.stringify(proposals.warnings));
  for (const proposal of proposals.proposals) {
    assert.equal(proposal.authorizationStatusType, 'RequiresHostApproval');
    assert.equal(proposal.predictedVisibleSampleCount > 0, true);
  }
  assert.equal(proposals.rendersTriggered, 0);
  const candidate = avoidance.find(
    (proposal) => proposal.predictedUnoccluded && proposal.predictedCoveredDirectionTypes.includes('Front'),
  );
  assert.ok(candidate !== undefined, 'an unoccluded candidate has to exist for the blocked front direction');

  // 1f. Independent verification: measuring from the proposed pose really is
  // unoccluded, and it closes the gap the original measurement reported.
  const candidateObservation = { ...observing('obs-candidate', candidate.cameraPose, revisedDigest), arrivalEventSucceeded: false };
  const verificationRequest = requestFor({
    sceneDigest: revisedDigest,
    route: movedRoute,
    observations: [
      observing('obs-entry', movedPose, revisedDigest, { arrivalEventSucceeded: true }),
      observing('obs-side', sidePose, revisedDigest),
      observing('obs-back', backPose, revisedDigest),
      candidateObservation,
    ],
  });
  const verification = measureObservationCoverage(verificationRequest, { triangles: revisedScene });
  const verifiedCoverage = targetReport(verification).observationCoverages.find((entry) => entry.observationId === 'obs-candidate');
  assert.equal(verifiedCoverage.occludedSampleCount, 0);
  assert.equal(verifiedCoverage.visibleSampleCount, candidate.predictedVisibleSampleCount);
  assert.equal(verifiedCoverage.visibleRatio, candidate.predictedVisibleRatio);
  assert.equal(targetReport(verification).coverageStatusType, 'Covered');
  assert.deepEqual(targetReport(verification).uncoveredDirectionTypes, []);
});

// ---------------------------------------------------------------------------------------------
// Positive case 2: a static target with only a front view
// ---------------------------------------------------------------------------------------------

test('positive: a static target seen only from the front exposes the back and becomes covered after the proposed views', () => {
  const request = requestFor({
    observations: [observing('obs-front', frontPose, baselineDigest)],
  });
  const measurement = measureObservationCoverage(request, { triangles: baselineScene });
  const target = targetReport(measurement);
  assert.equal(target.coverageStatusType, 'PartiallyCovered');
  assert.ok(target.uncoveredDirectionTypes.includes('Back'));
  assert.ok(target.uncoveredRegionTypes.includes('BackHemisphereUncovered'));
  assert.ok(target.uncoveredRegionTypes.includes('InsufficientViewCount'));
  assert.equal(target.distinctViewCount, 1);
  assert.ok(target.uncoveredSurfacePoints.length > 0);
  assert.ok(target.uncoveredSurfacePoints.some((point) => point.surfaceDirectionTypes.includes('Back')));

  const proposals = proposeCoverageCandidates({ request, measurement, triangles: baselineScene });
  const backside = proposals.proposals.filter((proposal) => proposal.reasonType === 'BacksideCoverage');
  assert.ok(backside.length > 0, 'a back coverage proposal is required');
  assert.ok(backside.some((proposal) => proposal.predictedResolvesRegionTypes.includes('BackHemisphereUncovered')));
  assert.ok(backside.some((proposal) => proposal.predictedUnoccluded && proposal.predictedCoveredDirectionTypes.includes('Back')));

  // Add the proposed viewpoints as real observations and the target becomes covered.
  const additions = proposals.proposals
    .filter((proposal) => proposal.predictedUnoccluded)
    .slice(0, 2)
    .map((proposal, index) =>
      observing(`obs-supplement-${index}`, proposal.cameraPose, baselineDigest, { arrivalEventSucceeded: false }),
    );
  assert.ok(additions.length >= 2);
  const supplemented = measureObservationCoverage(
    requestFor({ observations: [observing('obs-front', frontPose, baselineDigest), ...additions] }),
    { triangles: baselineScene },
  );
  const supplementedTarget = targetReport(supplemented);
  assert.equal(supplementedTarget.coverageStatusType, 'Covered');
  assert.deepEqual(supplementedTarget.uncoveredDirectionTypes, []);
  assert.ok(supplementedTarget.visibleRatio >= supplementedTarget.requiredVisibleRatio);
  assert.ok(supplementedTarget.distinctViewCount >= 3);
});

// ---------------------------------------------------------------------------------------------
// Negative case 1: the arrival event succeeded but the target is behind a wall
// ---------------------------------------------------------------------------------------------

test('negative: an arrival event that succeeded over a blocker is Occluded, never Covered', () => {
  const entry = [0, -8, 3];
  const blocker = blockerFor(entry);
  const scene = [...targetTriangles, ...blocker.triangles];
  const digest = geometryDigest(scene);
  const request = requestFor({
    sceneDigest: digest,
    observations: [
      observing('obs-arrival', cameraPose({ location: entry, lookAtPoint: TARGET_CENTER }), digest, { arrivalEventSucceeded: true }),
    ],
  });
  const measurement = measureObservationCoverage(request, { triangles: scene });
  const target = targetReport(measurement);

  assert.equal(target.coverageStatusType, 'Occluded');
  assert.notEqual(target.coverageStatusType, 'Covered');
  assert.equal(target.visibleSampleCount, 0);
  assert.ok(target.uncoveredRegionTypes.includes('OccludedRegion'));
  assert.ok(target.uncoveredRegionTypes.includes('InsufficientViewCount'));

  const occlusion = target.occlusions[0];
  assert.equal(occlusion.firstHitObject, 'EntryWall');
  const analytic = wallDistances(entry, blocker.planePoint, blocker.planeNormal);
  assert.ok(Math.abs(occlusion.firstHitDistance - Math.min(...analytic)) <= 1e-9);
  assert.ok(occlusion.targetDistance > occlusion.firstHitDistance);
  assert.equal(occlusion.occludedRatio, 1);

  const coverage = target.observationCoverages[0];
  assert.equal(coverage.arrivalEventSucceeded, true);
  assert.equal(coverage.visibleSampleCount, 0);
  assert.equal(coverage.occludedRatio, 1);
  assert.equal(coverage.usableView, false);
  const failure = measurement.failures.find(
    (entryFailure) => entryFailure.subjectType === 'Target' && entryFailure.subject === target.targetId,
  );
  assert.ok(failure !== undefined);
  assert.ok(measurement.coverageStatusType !== 'Covered');
});

// ---------------------------------------------------------------------------------------------
// Negative case 2: a frame recorded against another scene revision
// ---------------------------------------------------------------------------------------------

test('negative: a frame from another scene revision is stale, excluded and never coverage', () => {
  const blocker = blockerFor(frontPose.location);
  const revisedScene = [...targetTriangles, ...blocker.triangles];
  const revisedDigest = geometryDigest(revisedScene);
  assert.notEqual(revisedDigest, baselineDigest);

  const request = requestFor({
    sceneDigest: revisedDigest,
    observations: [observing('obs-old-front', frontPose, baselineDigest)],
  });
  const measurement = measureObservationCoverage(request, { triangles: revisedScene });
  const target = targetReport(measurement);

  assert.equal(measurement.sceneRevisionDigest, revisedDigest);
  assert.equal(measurement.staleObservationCount, 1);
  assert.equal(measurement.validObservationCount, 0);
  assert.equal(target.coverageStatusType, 'StaleObservationsOnly');
  assert.equal(target.visibleSampleCount, 0);
  assert.equal(target.visibleRatio, 0);
  assert.ok(target.uncoveredRegionTypes.includes('StaleSceneRevision'));
  assert.ok(target.uncoveredRegionTypes.includes('InsufficientViewCount'));
  assert.equal(measurement.observations[0].observationStatusType, 'StaleSceneRevision');
  assert.ok(measurement.failures.some((entry) => entry.code === FAILURE_CODES.staleSceneRevision));
  assert.ok(
    measurement.checks.some((entry) => entry.code === 'ObservationRejectedStaleSceneRevision'),
    'the rejection is recorded as evidence, not silently dropped',
  );

  // Mixing a stale and a valid frame still refuses to call the target covered:
  // one valid image is not coverage.
  const mixed = measureObservationCoverage(
    requestFor({
      sceneDigest: revisedDigest,
      observations: [
        observing('obs-old-front', frontPose, baselineDigest),
        observing('obs-new-side', sidePose, revisedDigest),
      ],
    }),
    { triangles: revisedScene },
  );
  assert.equal(mixed.staleObservationCount, 1);
  assert.equal(mixed.validObservationCount, 1);
  assert.notEqual(targetReport(mixed).coverageStatusType, 'Covered');
  assert.ok(targetReport(mixed).uncoveredRegionTypes.includes('StaleSceneRevision'));
  assert.ok(targetReport(mixed).uncoveredRegionTypes.includes('InsufficientViewCount'));
});

// ---------------------------------------------------------------------------------------------
// Negative case 3: a single image
// ---------------------------------------------------------------------------------------------

test('negative: one front image is never Covered and names the uncovered back hemisphere', () => {
  const measurement = measureObservationCoverage(
    requestFor({ observations: [observing('obs-front', frontPose, baselineDigest)] }),
    { triangles: baselineScene },
  );
  const target = targetReport(measurement);
  assert.notEqual(target.coverageStatusType, 'Covered');
  assert.ok(target.uncoveredDirectionTypes.includes('Back'));
  assert.ok(target.uncoveredRegionTypes.includes('InsufficientViewCount'));
  assert.ok(target.uncoveredRegionTypes.includes('BackHemisphereUncovered'));
  assert.ok(target.uncoveredRegionTypes.includes('VisibleRatioBelowRequired'));
  assert.equal(target.distinctViewCount, 1);
  assert.equal(target.usableObservationCount, 1);
  assert.ok(target.uncoveredSurfacePointCount > 0);
  assert.ok(target.uncoveredSurfacePoints.every((point) => Number.isSafeInteger(point.sampleIndex)));
  assert.equal(measurement.minimumObservationCount, 2);
});

// ---------------------------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------------------------

test('the measurement document is byte-for-byte deterministic for the same request and geometry', () => {
  const request = requestFor({
    observations: [
      observing('obs-front', frontPose, baselineDigest),
      observing('obs-side', sidePose, baselineDigest),
      observing('obs-back', backPose, baselineDigest),
    ],
  });
  const first = measureObservationCoverage(request, { triangles: baselineScene });
  const second = measureObservationCoverage(request, { triangles: baselineScene });
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
});
