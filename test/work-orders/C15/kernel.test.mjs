// Work order C15 - the pure geometry half of the merged geometry inspection.
//
// These cases need no Blender: they exercise the published predicates (Moller-Trumbore,
// the Akenine-Moller box/triangle separating axis test, and the sweep over a BVH) against
// scenes whose intrusion depths are known exactly, because the fixtures build the obstruction
// in the same frame the walkable volume is measured in.
//
// What the cases are here to prove, in the order of the work order:
//
//   1. a bent platform, a sloped doorway and a straight corridor are each read correctly;
//   2. the same physical scene, moved, rotated and re-expressed in centimetres, produces the
//      same physical answer - down to the metre values, not just the verdict;
//   3. a clean centreline over a blocked full width is a failure, not a pass;
//   4. a fog volume inside the walkable volume is never a collision;
//   5. an object whose physical class was never declared is reported as unknown, and the
//      coverage claim degrades with it;
//   6. a missing deck and a raised deck are reported as support gaps;
//   7. a joint that is open, offset or interpenetrating is measured and named.
//
// No scene name, sample count or coordinate from the historical incident is baked into an
// expectation: every number below is derived from the fixture's own declared dimensions.

import assert from 'node:assert/strict';
import test from 'node:test';

import { inspectMergedGeometry } from '../../../plugins/geometry-inspection/index.mjs';
import {
  buildRouteSamples,
  boxIntersectsTriangle,
  buildBvh,
  localTriangleIntersectsBox,
  rayCast,
  rayTriangleDistance,
} from '../../../plugins/geometry-inspection/spatial_kernel.mjs';
import {
  convertSceneUnit,
  curvedPlatformFogScene,
  curvedPlatformScene,
  findingSignatures,
  rotationFromAxisAngle,
  seamScene,
  slopedDoorwayScene,
  straightCorridorScene,
  supportGapScene,
  transformScene,
  volumeHitSignatures,
} from './fixtures/scenes.mjs';

const MILLIMETRE = 1e-3;
const INTRUSION_TOLERANCE = 1e-6;

function metres(value) {
  return value.meters;
}

function findingOf(result, codeType, objectId, detailType) {
  return result.findings.find(
    (finding) =>
      finding.codeType === codeType &&
      (objectId === undefined || finding.objectId === objectId) &&
      (detailType === undefined || finding.detailType === detailType),
  );
}

/**
 * Compare two inspection results as physical measurements.
 *
 * Only metre values are compared. The unit presentation is expected to differ, the physics is
 * not: a scene re-expressed in centimetres or rotated in space must measure the same depths,
 * the same arc positions and the same lateral offsets.
 */
function assertSamePhysics(expected, actual, tolerance) {
  assert.equal(actual.verdictType, expected.verdictType, 'verdict');
  assert.deepEqual(actual.counts, expected.counts, 'counts');
  assert.deepEqual(findingSignatures(actual), findingSignatures(expected), 'finding signatures');
  assert.equal(actual.fullVolumeIntersection.hits.length, expected.fullVolumeIntersection.hits.length, 'hit count');
  for (let index = 0; index < expected.fullVolumeIntersection.hits.length; index += 1) {
    const left = expected.fullVolumeIntersection.hits[index];
    const right = actual.fullVolumeIntersection.hits[index];
    assert.equal(right.objectId, left.objectId, `hit ${index} object`);
    assert.ok(
      Math.abs(metres(right.arcLength) - metres(left.arcLength)) <= tolerance,
      `hit ${index} arc length ${metres(right.arcLength)} vs ${metres(left.arcLength)}`,
    );
    assert.ok(
      Math.abs(metres(right.penetrationDepth) - metres(left.penetrationDepth)) <= tolerance,
      `hit ${index} depth ${metres(right.penetrationDepth)} vs ${metres(left.penetrationDepth)}`,
    );
    assert.ok(
      Math.abs(metres(right.lateralOffset) - metres(left.lateralOffset)) <= tolerance,
      `hit ${index} lateral ${metres(right.lateralOffset)} vs ${metres(left.lateralOffset)}`,
    );
    assert.ok(
      Math.abs(metres(right.height) - metres(left.height)) <= tolerance,
      `hit ${index} height ${metres(right.height)} vs ${metres(left.height)}`,
    );
  }
  assert.equal(
    actual.coverageReport.uncoveredRegions.length,
    expected.coverageReport.uncoveredRegions.length,
    'uncovered region count',
  );
  assert.deepEqual(
    actual.coverageReport.densifiedRegions.map((region) => region.reasonType),
    expected.coverageReport.densifiedRegions.map((region) => region.reasonType),
    'densification reasons',
  );
  assert.deepEqual(actual.coverageReport.scopeNotes, expected.coverageReport.scopeNotes, 'scope notes survive');
  assert.equal(actual.coverageReport.completeCoverage, expected.coverageReport.completeCoverage);
}

test('geometry: the reported primitive intersections match closed form values', () => {
  // A unit box centred on the origin, a triangle crossing it, and a ray that must hit it.
  const box = { center: [0, 0, 0], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], halfExtents: [0.5, 0.5, 0.5] };
  const crossing = [
    [-2, 0, 0.2],
    [2, 0, 0.2],
    [0, 1.5, 0.2],
  ];
  assert.equal(boxIntersectsTriangle(box, crossing), true);
  const separated = [
    [-2, 0, 0.8],
    [2, 0, 0.8],
    [0, 1.5, 0.8],
  ];
  assert.equal(boxIntersectsTriangle(box, separated), false);
  assert.equal(localTriangleIntersectsBox([[0, 0, 0], [0.1, 0, 0], [0, 0.1, 0]], [0.5, 0.5, 0.5]), true);

  // Moller-Trumbore: a ray down the z axis hits the triangle at z = 0.2, t = 0.8.
  const distance = rayTriangleDistance([0.25, 0.25, 1], [0, 0, -1], [[-1, -1, 0.2], [1, -1, 0.2], [0, 1, 0.2]]);
  assert.ok(distance !== null);
  assert.ok(Math.abs(distance - 0.8) < 1e-12, `ray parameter ${distance}`);
  assert.equal(rayTriangleDistance([5, 5, 1], [0, 0, -1], [[-1, -1, 0.2], [1, -1, 0.2], [0, 1, 0.2]]), null);

  // A BVH returns the nearest of two parallel triangles, both faces hit.
  const bvh = buildBvh([
    [[-1, -1, 1], [1, -1, 1], [0, 1, 1]],
    [[-1, -1, 0.5], [1, -1, 0.5], [0, 1, 0.5]],
  ]);
  const hit = rayCast(bvh, [0.2, 0.2, 3], [0, 0, -1], 10);
  assert.ok(hit !== null);
  assert.ok(Math.abs(hit.distance - 2) < 1e-12, `nearest face distance ${hit.distance}`);
  assert.equal(hit.triangleIndex, 0);
  assert.equal(rayCast(bvh, [0.2, 0.2, 0.4], [0, 0, -1], 10), null, 'the ray starts behind both faces');
});

test('positive: a bent platform, a sloped doorway and a straight corridor each report what they contain', () => {
  const bent = inspectMergedGeometry(curvedPlatformScene());
  assert.equal(bent.statusType, 'Inspected');
  assert.equal(bent.verdictType, 'Fail');
  assert.equal(bent.counts.volumeIntrusionHits > 0, true);
  assert.equal(bent.counts.centerlineHits, 0, 'the coping never crosses the centreline');
  const coping = findingOf(bent, 'ClearanceIntrusion', 'CopingInner01');
  assert.ok(coping !== undefined);
  assert.equal(coping.detailType, 'Volume');
  assert.ok(Math.abs(metres(coping.penetrationDepth) - 0.45) < INTRUSION_TOLERANCE, `depth ${metres(coping.penetrationDepth)}`);
  // The coping is only on the middle segment, so its arc range is inside that segment.
  assert.ok(metres(coping.worstArcLength) > 8 && metres(coping.worstArcLength) < 10, `arc ${metres(coping.worstArcLength)}`);
  for (const hit of bent.fullVolumeIntersection.hits) {
    assert.equal(hit.objectId, 'CopingInner01');
    assert.equal(hit.boundaryCrossed, true);
    assert.ok(Math.abs(metres(hit.lateralOffset) + 1.05) < INTRUSION_TOLERANCE, `lateral ${metres(hit.lateralOffset)}`);
    assert.ok(Math.abs(metres(hit.penetrationDepth) - 0.45) < INTRUSION_TOLERANCE);
    // The reported world point really is inside the walkable volume it intrudes into.
    assert.ok(Math.abs(metres(hit.lateralOffset)) <= 1.5 + INTRUSION_TOLERANCE);
    assert.ok(metres(hit.height) > 0 && metres(hit.height) < 2.4);
  }
  // Curvature densification happened at the two bends and is recorded.
  const curvature = bent.coverageReport.densifiedRegions.filter((region) => region.reasonType === 'Curvature');
  assert.equal(curvature.length, 2);
  assert.equal(bent.coverageReport.completeCoverage, true);

  const doorway = inspectMergedGeometry(slopedDoorwayScene());
  assert.equal(doorway.verdictType, 'Fail');
  const lintel = findingOf(doorway, 'ClearanceIntrusion', 'Lintel', 'Volume');
  assert.ok(lintel !== undefined);
  assert.equal(lintel.detailType, 'Volume');
  assert.ok(Math.abs(metres(lintel.penetrationDepth) - 0.35) < INTRUSION_TOLERANCE, `lintel depth ${metres(lintel.penetrationDepth)}`);
  const centreline = doorway.centerlineSampling.hits.find((hit) => hit.objectId === 'Lintel');
  assert.ok(centreline !== undefined, 'the lintel is also below the declared clearance on the centreline');
  assert.ok(Math.abs(metres(centreline.headroom) - 1.85) < INTRUSION_TOLERANCE, `headroom ${metres(centreline.headroom)}`);
  assert.ok(Math.abs(metres(centreline.deficit) - 0.35) < INTRUSION_TOLERANCE);
  const jamb = findingOf(doorway, 'ClearanceIntrusion', 'JambRight');
  assert.ok(jamb !== undefined);
  assert.ok(Math.abs(metres(jamb.penetrationDepth) - 0.6) < INTRUSION_TOLERANCE, `jamb depth ${metres(jamb.penetrationDepth)}`);
  assert.equal(
    doorway.coverageReport.densifiedRegions.some((region) => region.reasonType === 'Slope'),
    true,
    'the slope change at the foot of the climb is densified',
  );

  const straight = inspectMergedGeometry(straightCorridorScene());
  assert.equal(straight.verdictType, 'Pass');
  assert.deepEqual(straight.findings, []);
  assert.equal(straight.counts.volumeIntrusionHits, 0);
  assert.equal(straight.counts.centerlineHits, 0);
  assert.equal(straight.counts.supportGapHits, 0);
  assert.equal(straight.coverageReport.completeCoverage, true);
  assert.ok(Math.abs(metres(straight.routes[0].coveredLength) - 12) < 1e-9);
  assert.ok(straight.routes[0].sampleCount > 0);
  assert.ok(straight.coverageReport.scopeNotes.length > 0, 'the declared scope is always stated');
});

test('positive: moving, rotating and re-expressing a scene in centimetres measures the same physics', () => {
  const rotation = rotationFromAxisAngle([0.3, 0.5, 0.8], 0.7);
  const translation = [12.5, -7.25, 3.5];
  const scenes = [
    ['bent platform', curvedPlatformScene()],
    ['sloped doorway', slopedDoorwayScene()],
    ['straight corridor', straightCorridorScene()],
    ['support gap', supportGapScene()],
  ];
  for (const [label, base] of scenes) {
    const baseline = inspectMergedGeometry(base);
    const moved = inspectMergedGeometry(transformScene(base, { rotation, translation }));
    const centimetres = inspectMergedGeometry(convertSceneUnit(base, 'centimeter'));
    const movedCentimetres = inspectMergedGeometry(
      convertSceneUnit(transformScene(base, { rotation, translation }), 'centimeter'),
    );

    // Unit presentation really did change; the metre answer must not.
    assert.equal(centimetres.unit.lengthUnitType, 'centimeter');
    assert.equal(centimetres.unit.scaleLength, 0.01);
    assert.ok(
      Math.abs(centimetres.routes[0].coveredLength.value - metres(baseline.routes[0].coveredLength) * 100) < 1e-6,
      'the report speaks centimetres',
    );

    // Rotation and translation of a rigid scene are exact to floating point noise.
    assertSamePhysics(baseline, moved, 1e-9);
    // A unit change multiplies and divides by a non power of two factor; the physical
    // measurement is still the same to a nanometre.
    assertSamePhysics(baseline, centimetres, 1e-6);
    assertSamePhysics(baseline, movedCentimetres, 1e-6);
    assert.equal(moved.unit.lengthUnitType, 'meter');
    assert.deepEqual(moved.upAxis.map((value) => Number(value.toFixed(12))), applying(rotation, base.upAxis).map((value) => Number(value.toFixed(12))));
  }
});

test('counterexample: the centreline is clean while the inner coping blocks the full width', () => {
  const result = inspectMergedGeometry(curvedPlatformScene());
  // This is the whole reason two tiers exist: the centreline rays see nothing.
  assert.equal(result.centerlineSampling.hitCount, 0);
  assert.equal(result.counts.centerlineHits, 0);
  // The swept volume sees the coping that hangs over the inside of the bend.
  assert.ok(result.counts.volumeIntrusionHits > 0);
  const hit = result.fullVolumeIntersection.hits[0];
  assert.equal(hit.objectId, 'CopingInner01');
  assert.equal(result.verdictType, 'Fail');
  // Precise world coordinates, in the declared unit as well as in metres, plus the object,
  // the arc position and the depth.
  assert.ok(Array.isArray(hit.point.value) && hit.point.value.length === 3);
  assert.equal(hit.point.unitType, 'meter');
  assert.deepEqual(hit.point.value, hit.point.meters);
  assert.ok(Math.abs(metres(hit.lateralOffset) + 1.05) < INTRUSION_TOLERANCE);
  assert.ok(hit.arcLength.meters > 0);
  assert.ok(Math.abs(hit.penetrationDepth.meters - 0.45) < INTRUSION_TOLERANCE);
  assert.equal(result.affectedObjects.length, 1);
  assert.equal(result.affectedObjects[0].objectId, 'CopingInner01');
  assert.ok(Math.abs(result.affectedObjects[0].maximumPenetrationDepth.meters - 0.45) < INTRUSION_TOLERANCE);
});

test('counterexample: a fog volume in the middle of the walkable volume is not a collision', () => {
  const frame = { along: [1, 0, 0], lateral: [0, 1, 0], normal: [0, 0, 1] };
  const fog = {
    objectId: 'FogBank',
    triangles: [
      // A two metre cube of volume fog sitting exactly in the middle of the corridor.
      ...boxTriangles([6, 0, 1.0], [frame.along, frame.lateral, frame.normal], [2, 1.5, 1.0]),
    ],
  };
  const trigger = {
    objectId: 'TriggerCurtain',
    triangles: boxTriangles([3, 0, 1.0], [frame.along, frame.lateral, frame.normal], [0.1, 1.4, 1.0]),
  };
  const scene = straightCorridorScene({
    extraObjects: [fog, trigger],
    extraClassifications: [
      { objectId: 'FogBank', collisionClassType: 'VisualOnlyVolume' },
      { objectId: 'TriggerCurtain', collisionClassType: 'PassThroughTrigger' },
    ],
  });
  const result = inspectMergedGeometry(scene);

  // The fog and the trigger are in the volume and the result still passes: neither was used
  // as collision geometry.
  assert.equal(result.counts.volumeIntrusionHits, 0);
  assert.equal(result.counts.centerlineHits, 0);
  assert.equal(result.verdictType, 'Pass');
  assert.deepEqual(result.findings, []);
  assert.equal(result.coverageReport.completeCoverage, true);

  // Excluded is not the same as ignored: both are named, with their triangle counts.
  assert.deepEqual(result.coverageReport.visualOnlyExcluded, [
    { objectId: 'FogBank', triangleCount: 12, reasonType: 'VisualOnlyExcluded' },
  ]);
  assert.deepEqual(result.coverageReport.passThroughExcluded, [
    { objectId: 'TriggerCurtain', triangleCount: 12, reasonType: 'PassThroughTriggerExcluded' },
  ]);
  assert.equal(result.counts.visualOnlyExcludedCount, 1);
  assert.equal(result.counts.passThroughExcludedCount, 1);
  assert.deepEqual(result.classifications.solidObstacle, ['Wall00L', 'Wall00R']);
  assert.equal(result.classifications.visualOnlyVolume[0], 'FogBank');

  // The same fog in the bent scene: switching the coping from solid to fog turns a failure
  // into a pass, which proves the classification, not the geometry, decided the verdict.
  const bentFog = inspectMergedGeometry(curvedPlatformFogScene());
  assert.equal(bentFog.verdictType, 'Pass');
  assert.equal(bentFog.counts.volumeIntrusionHits, 0);
  assert.deepEqual(bentFog.coverageReport.visualOnlyExcluded, [
    { objectId: 'CopingInner01', triangleCount: 12, reasonType: 'VisualOnlyExcluded' },
  ]);
});

test('counterexample: an object whose class was never declared is reported as unknown, not as solid', () => {
  const boulder = {
    objectId: 'Boulder',
    triangles: boxTriangles([6, 0, 0.6], [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [1.0, 1.0, 0.6]),
  };
  const scene = straightCorridorScene({ extraObjects: [boulder] });
  const result = inspectMergedGeometry(scene);

  // It is not silently treated as an obstacle...
  assert.equal(result.counts.volumeIntrusionHits, 0);
  assert.equal(result.counts.centerlineHits, 0);
  // ...and it is not silently ignored either: it is named, counted and the coverage claim
  // is withdrawn for the arc range it occupies.
  assert.deepEqual(result.coverageReport.unclassifiedObjects, [
    { objectId: 'Boulder', triangleCount: 12, reasonType: 'UnclassifiedObject' },
  ]);
  assert.equal(result.counts.unclassifiedObjectCount, 1);
  assert.equal(result.verdictType, 'Indeterminate');
  assert.equal(result.coverageReport.completeCoverage, false);
  const unknown = findingOf(result, 'UnclassifiedObject', 'Boulder');
  assert.ok(unknown !== undefined);
  assert.equal(unknown.severityType, 'Warning');
  const overlap = result.coverageReport.uncoveredRegions.find(
    (region) => region.reasonType === 'UnclassifiedObjectOverlap',
  );
  assert.ok(overlap !== undefined);
  assert.equal(overlap.objectId, 'Boulder');
  assert.equal(overlap.routeId, 'main');
  assert.ok(overlap.arcStart.meters < 6 && overlap.arcEnd.meters > 6, 'the unknown object occupies the middle of the route');

  // A declared object that is not in the scene is a warning too, never a silent match.
  const missing = inspectMergedGeometry(
    straightCorridorScene({
      extraClassifications: [{ objectId: 'GhostPart', collisionClassType: 'SolidObstacle' }],
    }),
  );
  assert.deepEqual(missing.coverageReport.missingClassificationTargets, ['GhostPart']);
  assert.ok(findingOf(missing, 'ClassificationTargetMissing', 'GhostPart') !== undefined);
  assert.equal(missing.coverageReport.completeCoverage, false);
  assert.equal(missing.verdictType, 'Indeterminate');
});

test('support: a missing deck plate and a raised deck plate are both reported as gaps', () => {
  const result = inspectMergedGeometry(supportGapScene());
  assert.equal(result.verdictType, 'Fail');
  const missing = result.supportCoverage.gaps.filter((gap) => gap.detailType === 'MissingSupport');
  assert.ok(missing.length > 0, 'the hole under the route is reported');
  for (const gap of missing) {
    assert.ok(gap.arcLength.meters > 4.9 && gap.arcLength.meters < 6.0, `hole arc ${gap.arcLength.meters}`);
    assert.equal(gap.objectId, null);
  }
  const raised = result.supportCoverage.gaps.filter((gap) => gap.detailType === 'LevelJump');
  assert.ok(raised.length > 0, 'the raised plate under the route is reported');
  for (const gap of raised) {
    assert.equal(gap.objectId, 'DeckC');
    assert.ok(Math.abs(Math.abs(gap.drop.meters) - 0.15) < 1e-6, `level jump ${gap.drop.meters}`);
  }
  const findings = result.findings.filter((finding) => finding.codeType === 'SupportGap');
  assert.deepEqual(findings.map((finding) => finding.detailType).sort(), ['LevelJump', 'MissingSupport']);
  assert.equal(result.coverageReport.completeCoverage, true);
});

test('seams: an open joint, an offset joint and an interpenetrating joint are each measured', () => {
  const clean = inspectMergedGeometry(seamScene('clean'));
  assert.equal(clean.seams.defectCount, 0);
  assert.equal(clean.seams.interfaces[0].sampleCount > 0, true);
  assert.equal(clean.verdictType, 'Pass');

  const gap = inspectMergedGeometry(seamScene('gap'));
  const gapFinding = findingOf(gap, 'SeamGap');
  assert.ok(gapFinding !== undefined, JSON.stringify(gap.findings, null, 2));
  assert.equal(gapFinding.detailType, 'VoidBetweenParts');
  assert.ok(Math.abs(gapFinding.magnitude.meters - 0.05) < 1e-6, `gap width ${gapFinding.magnitude.meters}`);
  assert.equal(gap.seams.defectCount > 0, true);
  assert.equal(gap.verdictType, 'Fail');

  const step = inspectMergedGeometry(seamScene('step'));
  const stepFinding = findingOf(step, 'SeamStep');
  assert.ok(stepFinding !== undefined, JSON.stringify(step.findings, null, 2));
  assert.equal(stepFinding.detailType, 'SurfaceOffset');
  assert.ok(Math.abs(stepFinding.magnitude.meters - 0.05) < 1e-6, `step height ${stepFinding.magnitude.meters}`);

  const overlap = inspectMergedGeometry(seamScene('interpenetration'));
  const overlapFinding = findingOf(overlap, 'SeamInterpenetration');
  assert.ok(overlapFinding !== undefined, JSON.stringify(overlap.findings, null, 2));
  assert.equal(overlapFinding.detailType, 'PartsOverlap');
  assert.ok(Math.abs(overlapFinding.magnitude.meters - 0.04) < 1e-6, `overlap ${overlapFinding.magnitude.meters}`);

  // Every seam sample carries its own measurement, so a reader can audit the aggregate.
  const sample = step.seams.interfaces[0].samples[0];
  assert.equal(sample.coordinate.unitType, 'meter');
  assert.ok('stepOffsetA' in sample && 'stepOffsetB' in sample);
});

test('contract: a document that disagrees with itself about units is refused', () => {
  const base = straightCorridorScene();
  const inconsistent = { ...base, scaleLength: 1, lengthUnitType: 'centimeter' };
  assert.throws(
    () => inspectMergedGeometry(inconsistent),
    (error) => error.code === 'UnitContractMismatch',
  );
  const imperial = { ...base, unitSystem: 'IMPERIAL' };
  assert.throws(
    () => inspectMergedGeometry(imperial),
    (error) => error.code === 'UnitContractMismatch',
  );
  const unknownClass = structuredClone(base);
  unknownClass.objectClassifications[0].collisionClassType = 'Solid';
  assert.throws(
    () => inspectMergedGeometry(unknownClass),
    (error) => error.code === 'InspectionSchema',
  );
  const noPoints = structuredClone(base);
  noPoints.routes[0].points = [[0, 0, 0]];
  assert.throws(
    () => inspectMergedGeometry(noPoints),
    (error) => error.code === 'InspectionSchema',
  );
  const zeroWidth = structuredClone(base);
  zeroWidth.routes[0].width = 0;
  assert.throws(
    () => inspectMergedGeometry(zeroWidth),
    (error) => error.code === 'InspectionSchema',
  );
  // A route that runs along the declared up axis has no lateral frame; that is refused
  // instead of being answered with a guessed frame.
  const vertical = structuredClone(base);
  vertical.routes[0].points = [[0, 0, 0], [0, 0, 5]];
  assert.throws(
    () => inspectMergedGeometry(vertical),
    (error) => error.code === 'RouteLateralUndefined',
  );
});

test('densification: curvature, slope and interface proximity each add samples, and are recorded', () => {
  const points = [[0, 0, 0], [6, 0, 0], [6 + 6 * Math.cos(0.6), 6 * Math.sin(0.6), 0]];
  const interfacePositions = [[6, 0, 0]];
  const base = {
    routeId: 'bend',
    points,
    width: 3,
    sampling: {
      maxSpacing: 1.0,
      minimumSpacing: 0.05,
      maxLateralSpacing: 1.0,
      maxTurnAngle: Math.PI,
      maxSlopeChange: Math.PI,
    },
  };
  const undensified = buildRouteSamples(base, [0, 0, 1], []);
  assert.deepEqual(undensified.densifiedRegions, []);
  const densified = buildRouteSamples(
    {
      ...base,
      sampling: { ...base.sampling, maxTurnAngle: 5 * (Math.PI / 180), maxSlopeChange: 5 * (Math.PI / 180) },
    },
    [0, 0, 1],
    interfacePositions,
  );
  assert.ok(densified.samples.length > undensified.samples.length);
  const reasons = new Set(densified.densifiedRegions.map((region) => region.reasonType));
  assert.equal(reasons.has('Curvature'), true);
  assert.equal(reasons.has('Interface'), true);
  // Length is preserved: densification only subdivides, it never moves the polyline.
  assert.ok(Math.abs(densified.coveredLength - undensified.coveredLength) < 1e-9);
  assert.ok(Math.abs(densified.coveredLength - densified.totalLength) < 1e-9);
  for (const region of densified.densifiedRegions) {
    assert.ok(region.arcEnd >= region.arcStart);
    assert.ok(region.sampleCount > 0);
  }
});

test('coverage: the report states what was inspected, what was excluded and what was not covered', () => {
  const result = inspectMergedGeometry(curvedPlatformScene());
  const coverage = result.coverageReport;
  assert.equal(coverage.unitType, 'meter');
  assert.ok(Math.abs(coverage.coveredRouteLength.meters - coverage.declaredRouteLength.meters) < 1e-9);
  assert.deepEqual(coverage.missingClassificationTargets, []);
  assert.deepEqual(coverage.unclassifiedObjects, []);
  assert.ok(coverage.densifiedRegions.length > 0);
  assert.ok(coverage.scopeNotes.length >= 4);
  for (const note of coverage.scopeNotes) assert.equal(typeof note, 'string');
  // The counters are consistent with the arrays next to them.
  const counts = result.counts;
  assert.equal(counts.centerlineHits, result.centerlineSampling.hits.length);
  assert.equal(counts.volumeIntrusionHits, result.fullVolumeIntersection.hits.length);
  assert.equal(counts.supportGapHits, result.supportCoverage.gaps.length);
  assert.equal(counts.sampleCount, result.routes.reduce((total, route) => total + route.sampleCount, 0));
  assert.equal(counts.seamDefectHits, result.seams.defectCount);
});

function applying(rotation, point) {
  return [
    rotation[0][0] * point[0] + rotation[0][1] * point[1] + rotation[0][2] * point[2],
    rotation[1][0] * point[0] + rotation[1][1] * point[1] + rotation[1][2] * point[2],
    rotation[2][0] * point[0] + rotation[2][1] * point[1] + rotation[2][2] * point[2],
  ];
}

function boxTriangles(center, axes, halfExtents) {
  const [a0, a1, a2] = axes;
  const corner = (sx, sy, sz) => [
    center[0] + a0[0] * sx * halfExtents[0] + a1[0] * sy * halfExtents[1] + a2[0] * sz * halfExtents[2],
    center[1] + a0[1] * sx * halfExtents[0] + a1[1] * sy * halfExtents[1] + a2[1] * sz * halfExtents[2],
    center[2] + a0[2] * sx * halfExtents[0] + a1[2] * sy * halfExtents[1] + a2[2] * sz * halfExtents[2],
  ];
  const v = {
    '000': corner(-1, -1, -1),
    '001': corner(-1, -1, 1),
    '010': corner(-1, 1, -1),
    '011': corner(-1, 1, 1),
    '100': corner(1, -1, -1),
    '101': corner(1, -1, 1),
    '110': corner(1, 1, -1),
    '111': corner(1, 1, 1),
  };
  const faces = [
    ['000', '001', '011', '010'],
    ['100', '110', '111', '101'],
    ['000', '100', '101', '001'],
    ['010', '011', '111', '110'],
    ['000', '010', '110', '100'],
    ['001', '101', '111', '011'],
  ];
  const triangles = [];
  for (const [a, b, c, d] of faces) {
    triangles.push([v[a], v[b], v[c]]);
    triangles.push([v[a], v[c], v[d]]);
  }
  return triangles;
}
