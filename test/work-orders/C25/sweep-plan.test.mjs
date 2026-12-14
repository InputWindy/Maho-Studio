// Work order C25 - positive geometry cases that need no Blender.
//
// One plan document covers a ramp, a reverse bend S-curve, an open path and a
// closed ring, with two different profiles. Every assertion below is a geometric
// invariant, not a golden number:
//
//   * the emitted polyline stays inside the declared chordal budget, and the
//     deviation is measured from the curve, never assumed;
//   * the cross-section stays rigid (radius and edge lengths preserved);
//   * the parallel transport frame does not flip at an inflection, and it is
//     orthonormal everywhere;
//   * the ZUpConstrained frame really is horizontal, and it refuses a vertical
//     tangent instead of silently renormalising;
//   * arc length is exact on the emitted polyline and inverts through the table;
//   * the placement identities and arc lengths are complete and stable, and the
//     transform is a proper rotation;
//   * a declared interface plane is measured against the real ring;
//   * a closed loop closes without a twist (the Double Reflection closure defect).
//
// No machine path is written into this file.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_TOLERANCES,
  FRAME_MODE_TYPES,
  SWEEP_ERROR_CODES,
  computeCurvature,
  distancePointToSegment,
  doubleReflectionStep,
  newellNormal,
  parameterAtArcLength,
  planCurveSweep,
  placementIdOf,
  sweepPlanDigest,
  trianglesIntersect,
  validateSweepPlan,
} from '../../../plugins/blender/sweep/index.mjs';

const CLOSED_RECTANGLE = Object.freeze({
  points: [[-0.5, -0.2], [0.5, -0.2], [0.5, 0.2], [-0.5, 0.2]],
  origin: [0, 0],
  closed: true,
});

const OPEN_STRIP = Object.freeze({
  points: [[-0.4, -0.05], [-0.2, 0.0], [0.0, 0.05], [0.2, 0.0], [0.4, -0.05]],
  origin: [0, 0],
  closed: false,
});

const RAMP_POINTS = Object.freeze([[0, 0, 0], [4, 0, 1.5], [8, 1, 3], [12, 2, 3.5]]);

// A planar S in the XY plane: the tangent turns left then right, so the curvature
// changes sign and a Frenet normal would flip by pi.
const S_CURVE_POINTS = Object.freeze([[0, 0, 0], [2, 0.9, 0], [4, -0.9, 0], [6, 0, 0], [8, 0.9, 0]]);

function rampPlan(overrides = {}) {
  return {
    curveId: 'railing-ramp',
    unitSystem: 'METRIC',
    scaleLength: 1,
    path: { pathType: 'CatmullRom', points: RAMP_POINTS.map((point) => [...point]), closed: false },
    profile: { ...CLOSED_RECTANGLE, points: CLOSED_RECTANGLE.points.map((point) => [...point]) },
    frameModeType: 'ParallelTransport',
    chordTolerance: 1e-3,
    angleToleranceRad: 0.1,
    repeatPlacements: { spacing: 1.5, startOffset: 0.25, memberSize: [0.08, 0.08, 0.6] },
    ...overrides,
  };
}

function sCurvePlan(overrides = {}) {
  return {
    curveId: 'balustrade-s',
    path: { pathType: 'CatmullRom', points: S_CURVE_POINTS.map((point) => [...point]), closed: false },
    profile: { ...OPEN_STRIP, points: OPEN_STRIP.points.map((point) => [...point]) },
    frameModeType: 'ParallelTransport',
    chordTolerance: 1e-3,
    angleToleranceRad: 0.08,
    ...overrides,
  };
}

/** A closed ring built from eight periodic Catmull-Rom knots on a circle. */
function ringPlan(overrides = {}) {
  const points = [];
  for (let index = 0; index < 8; index += 1) {
    const angle = (index / 8) * Math.PI * 2;
    points.push([Math.cos(angle) * 3, Math.sin(angle) * 3, 0]);
  }
  return {
    curveId: 'ring-loop',
    path: { pathType: 'CatmullRom', points, closed: true },
    profile: { ...CLOSED_RECTANGLE, points: CLOSED_RECTANGLE.points.map((point) => [...point]) },
    frameModeType: 'ParallelTransport',
    chordTolerance: 1e-3,
    angleToleranceRad: 0.08,
    repeatPlacements: { spacing: 0.9, memberSize: [0.05, 0.05, 0.3] },
    ...overrides,
  };
}

function assertPlanIsPlanned(planned) {
  assert.equal(
    planned.statusType,
    'Planned',
    `plan refused with ${planned.code}: ${planned.diagnostics.map((entry) => entry.message).join(' | ')}`,
  );
  assert.equal(planned.code, 'SweepPlanReady');
  assert.deepEqual(planned.diagnostics.filter((entry) => entry.severityType === 'Error'), []);
}

/** Orthonormality and handedness of every sample frame. */
function assertFramesOrthonormal(planned) {
  for (const sample of planned.samples) {
    const { tangent, normal, binormal } = sample;
    const length = (vector) => Math.hypot(vector[0], vector[1], vector[2]);
    assert.ok(Math.abs(length(tangent) - 1) < 1e-9, `tangent length at ${sample.index}`);
    assert.ok(Math.abs(length(normal) - 1) < 1e-9, `normal length at ${sample.index}`);
    assert.ok(Math.abs(length(binormal) - 1) < 1e-9, `binormal length at ${sample.index}`);
    assert.ok(Math.abs(tangent[0] * normal[0] + tangent[1] * normal[1] + tangent[2] * normal[2]) < 1e-9, `T.N at ${sample.index}`);
    assert.ok(Math.abs(tangent[0] * binormal[0] + tangent[1] * binormal[1] + tangent[2] * binormal[2]) < 1e-9, `T.B at ${sample.index}`);
    assert.ok(Math.abs(normal[0] * binormal[0] + normal[1] * binormal[1] + normal[2] * binormal[2]) < 1e-9, `N.B at ${sample.index}`);
    // N x B = T keeps the frame right handed, which is what makes the ring a proper
    // rotation of the profile instead of its mirror image.
    const cross = [
      normal[1] * binormal[2] - normal[2] * binormal[1],
      normal[2] * binormal[0] - normal[0] * binormal[2],
      normal[0] * binormal[1] - normal[1] * binormal[0],
    ];
    for (let axis = 0; axis < 3; axis += 1) assert.ok(Math.abs(cross[axis] - tangent[axis]) < 1e-9, `N x B at ${sample.index}`);
  }
}

function assertProfileIsRigid(planned) {
  const radii = planned.profile.points.map((point) => Math.hypot(
    point[0] - planned.profile.origin[0],
    point[1] - planned.profile.origin[1],
  ));
  for (const ring of planned.rings) {
    for (const [index, vertex] of ring.vertices.entries()) {
      const measured = Math.hypot(
        vertex[0] - ring.center[0],
        vertex[1] - ring.center[1],
        vertex[2] - ring.center[2],
      );
      assert.ok(Math.abs(measured - radii[index]) < 1e-9, `profile vertex ${index} of ring ${ring.sampleIndex} kept its radius`);
    }
  }
  assert.ok(
    planned.deviations.maxProfileDeviation <= DEFAULT_TOLERANCES.profileDeviationTolerance,
    `profile deviation ${planned.deviations.maxProfileDeviation}`,
  );
}

test('ramp: a climbing Catmull-Rom path is swept inside the chordal budget', () => {
  const planned = planCurveSweep(rampPlan());
  assertPlanIsPlanned(planned);

  // The declared deviation is measured from the curve to every emitted chord.
  assert.ok(planned.totals.sampleCount > 20, `only ${planned.totals.sampleCount} samples`);
  assert.ok(
    planned.deviations.maxChordDeviation <= planned.tolerance.chordTolerance,
    `chord deviation ${planned.deviations.maxChordDeviation} exceeds ${planned.tolerance.chordTolerance}`,
  );
  for (const entry of planned.chordProbes) {
    const start = planned.samples[entry.sampleIndex].position;
    const end = planned.samples[entry.sampleIndex + 1]?.position ?? planned.samples[0].position;
    for (const position of entry.positions) {
      const measured = distancePointToSegment(position, start, end);
      assert.ok(measured <= planned.tolerance.chordTolerance * (1 + 1e-9), `chord ${entry.sampleIndex} deviates ${measured}`);
    }
  }

  // The polyline is shorter than the curve, by the chordal budget and no more.
  const relative = Math.abs(planned.totals.pathLength - planned.totals.curveArcLength) / planned.totals.curveArcLength;
  assert.ok(relative < 1e-4, `polyline ${planned.totals.pathLength} against curve ${planned.totals.curveArcLength}`);

  assertFramesOrthonormal(planned);
  assertProfileIsRigid(planned);

  // Arc length is strictly increasing and starts at zero.
  assert.equal(planned.samples[0].arcLength, 0);
  for (let index = 1; index < planned.samples.length; index += 1) {
    assert.ok(planned.samples[index].arcLength > planned.samples[index - 1].arcLength, `arc length at ${index} is not increasing`);
  }
  assert.ok(Math.abs(planned.samples[planned.samples.length - 1].arcLength - planned.totals.pathLength) < 1e-12);

  // The placement table covers the whole path with the declared spacing.
  const expectedCount = Math.floor(
    (planned.totals.pathLength - 0.25 - 0) / 1.5 + 1e-9,
  ) + 1;
  assert.equal(planned.placements.length, expectedCount);
  assert.ok(planned.deviations.maxPlacementArcLengthError < 1e-9, `placement arc length error ${planned.deviations.maxPlacementArcLengthError}`);
  for (const [order, placement] of planned.placements.entries()) {
    assert.equal(placement.placementId, placementIdOf('railing-ramp', order));
    assert.match(placement.placementId, /^railing-ramp\/placement\/[0-9]{4}$/);
    assert.ok(Math.abs(placement.arcLength - (0.25 + order * 1.5)) < 1e-8, `placement ${order} at ${placement.arcLength}`);
    assert.ok(Math.abs(placement.arcLength - placement.requestedArcLength) < 1e-9);
  }
});

test('reverse bend: the parallel transport frame does not flip at the inflection', () => {
  const planned = planCurveSweep(sCurvePlan());
  assertPlanIsPlanned(planned);
  assertFramesOrthonormal(planned);

  // The curve really does change the side it bends towards: the signed z component
  // of consecutive chord cross products takes both signs. A Frenet normal would
  // follow that sign, i.e. flip by pi exactly at the inflection.
  const signs = new Set();
  for (let index = 1; index + 1 < planned.samples.length; index += 1) {
    const previous = planned.samples[index - 1].position;
    const current = planned.samples[index].position;
    const next = planned.samples[index + 1].position;
    const a = [current[0] - previous[0], current[1] - previous[1], current[2] - previous[2]];
    const b = [next[0] - current[0], next[1] - current[1], next[2] - current[2]];
    const signed = a[0] * b[1] - a[1] * b[0];
    if (Math.abs(signed) > 1e-6) signs.add(Math.sign(signed));
  }
  assert.deepEqual([...signs].sort(), [-1, 1], 'the S-curve must bend both ways');

  // The plane normal is continuous: every sample keeps the +Z normal, and every
  // neighbouring pair stays on the same side. This is the property the Frenet frame
  // loses and the reason the kernel uses Wang et al. (2008).
  for (const sample of planned.samples) {
    assert.ok(Math.abs(sample.normal[2] - 1) < 1e-9, `sample ${sample.index} normal ${sample.normal.join(',')}`);
  }
  let smallestDot = 1;
  for (let index = 1; index < planned.samples.length; index += 1) {
    const left = planned.samples[index - 1].normal;
    const right = planned.samples[index].normal;
    smallestDot = Math.min(smallestDot, left[0] * right[0] + left[1] * right[1] + left[2] * right[2]);
  }
  assert.ok(smallestDot > 1 - 1e-12, `the transported normal jumped: smallest neighbour dot ${smallestDot}`);

  // The planar curve's own curvature does reach an inflection, so the test is about
  // a real degeneracy and not about a path that never bends.
  const curvature = computeCurvature(planned.samples, false);
  const largest = Math.max(...curvature);
  assert.ok(largest > 0.05, 'the S-curve must bend');
  const smallest = Math.min(...curvature.slice(1, -1));
  assert.ok(smallest < largest * 0.2, `an inflection is expected, smallest curvature ${smallest} against ${largest}`);
});

test('ZUpConstrained keeps the cross-section horizontal on a ramp and refuses a vertical tangent', () => {
  const constrained = planCurveSweep(rampPlan({ frameModeType: 'ZUpConstrained' }));
  assertPlanIsPlanned(constrained);
  for (const sample of constrained.samples) {
    assert.ok(Math.abs(sample.normal[2]) < 1e-9, `sample ${sample.index} normal is not horizontal: ${sample.normal.join(',')}`);
  }
  // The binormal carries the vertical component of the profile: it must be tilted
  // because the path climbs.
  const vertical = constrained.samples.map((sample) => Math.abs(sample.binormal[2]));
  assert.ok(Math.max(...vertical) > 0.2, 'a climbing path must tilt the up axis');

  // The parallel transport frame keeps a different orientation: on the same ramp its
  // normal is *not* horizontal, which is the difference between the two modes.
  const transported = planCurveSweep(rampPlan());
  assertPlanIsPlanned(transported);
  assert.ok(
    transported.samples.some((sample) => Math.abs(sample.normal[2]) > 0.05),
    'the transported frame must differ from the constrained one',
  );

  // A vertical tangent has no horizontal cross-section: refuse, name the sample.
  const verticalPlan = {
    curveId: 'shaft',
    path: { pathType: 'Polyline', points: [[0, 0, 0], [0, 0, 4], [0, 0, 8]], closed: false },
    profile: { ...CLOSED_RECTANGLE, points: CLOSED_RECTANGLE.points.map((point) => [...point]) },
    frameModeType: 'ZUpConstrained',
  };
  const refused = planCurveSweep(verticalPlan);
  assert.equal(refused.statusType, 'Rejected');
  assert.equal(refused.code, SWEEP_ERROR_CODES.verticalTangentDegeneracy);
  assert.ok(refused.diagnostics.some((entry) => entry.code === SWEEP_ERROR_CODES.verticalTangentDegeneracy));
  // The report still names the offending samples instead of hiding them.
  assert.ok(refused.samples.length > 0);
});

test('closed ring: the frame closes on itself, so the seam has no twist', () => {
  const planned = planCurveSweep(ringPlan());
  assertPlanIsPlanned(planned);

  assert.equal(planned.closed, true);
  assert.equal(planned.seamReport.statusType, 'Continuous');
  assert.ok(Math.abs(planned.seamReport.positionGap) < 1e-9, `seam position gap ${planned.seamReport.positionGap}`);
  // A planar closed curve is the case where the double reflection closure defect is
  // exactly zero: the plane normal is invariant under the transport.
  assert.ok(Math.abs(planned.seamReport.twistDefectRad) < 1e-9, `twist defect ${planned.seamReport.twistDefectRad}`);
  assert.ok(Math.abs(planned.seamReport.closureVertexGap) < 1e-9, `closure vertex gap ${planned.seamReport.closureVertexGap}`);
  assert.ok(planned.seamReport.tangentAngleJumpRad <= planned.tolerance.seamAngleToleranceRad);

  // Every ring is normal to the ring plane, and the loop measures its own length.
  const measured = planned.samples.reduce((total, sample, index) => {
    if (index === 0) return 0;
    return total + Math.hypot(
      sample.position[0] - planned.samples[index - 1].position[0],
      sample.position[1] - planned.samples[index - 1].position[1],
      sample.position[2] - planned.samples[index - 1].position[2],
    );
  }, 0) + Math.hypot(
    planned.samples[0].position[0] - planned.samples[planned.samples.length - 1].position[0],
    planned.samples[0].position[1] - planned.samples[planned.samples.length - 1].position[1],
    planned.samples[0].position[2] - planned.samples[planned.samples.length - 1].position[2],
  );
  assert.ok(Math.abs(measured - planned.totals.pathLength) < 1e-12, `closed length ${measured} against ${planned.totals.pathLength}`);
  // A radius 3 circle is 18.85 units long; a Catmull-Rom ring through eight knots is
  // slightly shorter, and the test only pins that it is the right order of magnitude.
  assert.ok(planned.totals.pathLength > 18 && planned.totals.pathLength < 19.2, `ring length ${planned.totals.pathLength}`);

  // The last sample is a real ring, not a copy of the first: the closing band has a
  // finite length.
  const last = planned.rings[planned.rings.length - 1];
  assert.ok(Math.hypot(last.center[0] - planned.rings[0].center[0], last.center[1] - planned.rings[0].center[1]) > 1e-3);
  assert.ok(planned.placements.length > 10);
});

test('two different profiles sweep on the same path and both stay rigid', () => {
  const closedProfile = planCurveSweep(rampPlan());
  const openProfile = planCurveSweep(rampPlan({
    curveId: 'railing-open',
    profile: { ...OPEN_STRIP, points: OPEN_STRIP.points.map((point) => [...point]) },
  }));
  assertPlanIsPlanned(closedProfile);
  assertPlanIsPlanned(openProfile);

  assert.equal(closedProfile.totals.ringVertexCount, 4);
  assert.equal(closedProfile.totals.profileEdgeCount, 4);
  assert.equal(openProfile.totals.ringVertexCount, 5);
  assert.equal(openProfile.totals.profileEdgeCount, 4);

  // A closed profile produces a tube, an open profile a strip: the swept surface
  // must at least be non degenerate and every profile edge must keep its length.
  for (const planned of [closedProfile, openProfile]) {
    assertProfileIsRigid(planned);
    assert.ok(planned.rings.length > 10);
    for (const ring of planned.rings) assert.equal(ring.vertices.length, planned.totals.ringVertexCount);
  }

  // The open profile's ends are the strip borders: its ring is not closed, so the
  // first and last profile point stay apart.
  const firstRing = openProfile.rings[0].vertices;
  const gap = Math.hypot(
    firstRing[0][0] - firstRing[firstRing.length - 1][0],
    firstRing[0][1] - firstRing[firstRing.length - 1][1],
    firstRing[0][2] - firstRing[firstRing.length - 1][2],
  );
  assert.ok(gap > 0.1, `the open profile border must stay open, gap ${gap}`);
});

test('a declared interface plane is measured against the real ring', () => {
  // A straight path along +X with a rectangle profile: the opening the interface
  // declares is the physical size of the cross-section, not the profile's local axes.
  const straight = {
    curveId: 'bridge-deck',
    path: { pathType: 'Polyline', points: [[0, 0, 0], [10, 0, 0]], closed: false },
    profile: { points: [[-2, -0.5], [2, -0.5], [2, 0.5], [-2, 0.5]], origin: [0, 0], closed: true },
    frameModeType: 'ParallelTransport',
    chordTolerance: 1e-4,
    startInterface: { point: [0, 0, 0], normal: [-1, 0, 0], width: 1, height: 4 },
    endInterface: { point: [10, 0, 0], normal: [1, 0, 0], width: 1, height: 4 },
  };
  const planned = planCurveSweep(straight);
  assertPlanIsPlanned(planned);
  assert.equal(planned.seamReport.statusType, 'Continuous');
  const start = planned.seamReport.startInterface;
  assert.equal(start.statusType, 'Continuous');
  assert.ok(start.planeDistance < 1e-12, `plane distance ${start.planeDistance}`);
  assert.ok(start.tangentAngleRad < 1e-12, `tangent angle ${start.tangentAngleRad}`);
  assert.ok(Math.abs(start.measuredHeight - 4) < 1e-9, `measured height ${start.measuredHeight}`);
  assert.ok(Math.abs(start.measuredWidth - 1) < 1e-9, `measured width ${start.measuredWidth}`);
  assert.equal(planned.seamReport.endInterface.statusType, 'Continuous');

  // The whole straight path is one chord per flattening step: a straight line has no
  // sagitta, so the chordal budget is met with the two control points.
  assert.equal(planned.samples.length, 2);
  assert.equal(planned.totals.pathLength, 10);
  assert.equal(planned.deviations.maxChordDeviation, 0);
});

test('arc length inverts through the table and the plan is deterministic', () => {
  const document = sCurvePlan();
  const first = planCurveSweep(document);
  const second = planCurveSweep(sCurvePlan());
  assertPlanIsPlanned(first);
  assert.equal(first.planDigest, second.planDigest);
  // The digest a caller can compute before planning is the digest the plan reports.
  assert.equal(sweepPlanDigest(document), first.planDigest);

  // Same document, same numbers: the kernel has no clock and no random source.
  assert.deepEqual(first.samples, second.samples);
  assert.deepEqual(first.placements, second.placements);
  assert.deepEqual(first.totals, second.totals);

  // The inverse lookup lands back on the same arc length for every sample.
  for (const sample of first.samples) {
    const parameter = parameterAtArcLength(first.samples, sample.arcLength);
    assert.equal(parameter.segment, sample.segment);
    assert.ok(Math.abs(parameter.u - sample.u) < 1e-12, `sample ${sample.index} u ${parameter.u} against ${sample.u}`);
  }
  // And half way between two samples of the same segment stays inside the bracketing
  // interval instead of snapping to a sample.
  const pair = first.samples.findIndex((sample, index) => index + 1 < first.samples.length && first.samples[index + 1].segment === sample.segment);
  assert.ok(pair >= 0);
  const middle = (first.samples[pair].arcLength + first.samples[pair + 1].arcLength) / 2;
  const parameter = parameterAtArcLength(first.samples, middle);
  assert.equal(parameter.segment, first.samples[pair].segment);
  assert.ok(parameter.u > first.samples[pair].u && parameter.u < first.samples[pair + 1].u);

  // A tighter chord budget produces more samples and a smaller measured deviation.
  const coarse = planCurveSweep(sCurvePlan({ curveId: 'coarse', chordTolerance: 1e-2 }));
  const fine = planCurveSweep(sCurvePlan({ curveId: 'fine', chordTolerance: 1e-5 }));
  assertPlanIsPlanned(coarse);
  assertPlanIsPlanned(fine);
  assert.ok(fine.totals.sampleCount > coarse.totals.sampleCount);
  assert.ok(fine.deviations.maxChordDeviation < coarse.deviations.maxChordDeviation);
  assert.ok(coarse.deviations.maxChordDeviation <= 1e-2);
  assert.ok(fine.deviations.maxChordDeviation <= 1e-5);
});

test('the placement transform is a proper rotation around the curve', () => {
  const planned = planCurveSweep(rampPlan({ repeatPlacements: { spacing: 1.25, alignmentType: 'WorldUp', memberSize: [0.1, 0.1, 0.7] } }));
  assertPlanIsPlanned(planned);
  assert.ok(planned.placements.length > 5);

  for (const placement of planned.placements) {
    const rows = placement.matrixRows;
    assert.equal(rows.length, 4);
    assert.deepEqual(rows[3], [0, 0, 0, 1]);
    const columns = [0, 1, 2].map((column) => [rows[0][column], rows[1][column], rows[2][column]]);
    for (const column of columns) {
      assert.ok(Math.abs(Math.hypot(...column) - 1) < 1e-12, 'every basis column is a unit vector');
    }
    const determinant = columns[0][0] * (columns[1][1] * columns[2][2] - columns[1][2] * columns[2][1])
      - columns[1][0] * (columns[0][1] * columns[2][2] - columns[0][2] * columns[2][1])
      + columns[2][0] * (columns[0][1] * columns[1][2] - columns[0][2] * columns[1][1]);
    assert.ok(Math.abs(determinant - 1) < 1e-12, `determinant ${determinant}`);
    // WorldUp alignment means the member's up axis is the world up projected off the
    // tangent, never an arbitrary roll.
    assert.ok(placement.basis.up[2] > 0, `up axis ${placement.basis.up.join(',')}`);
    assert.ok(Math.abs(
      placement.basis.up[0] * placement.basis.forward[0]
      + placement.basis.up[1] * placement.basis.forward[1]
      + placement.basis.up[2] * placement.basis.forward[2],
    ) < 1e-12);
    // And the placement sits exactly on the emitted polyline, between the sample it
    // was transported from and the next one.
    const left = planned.samples[placement.leftSampleIndex];
    const right = planned.samples[placement.leftSampleIndex + 1] ?? planned.samples[0];
    assert.ok(distancePointToSegment(placement.position, left.position, right.position) < 1e-12);
    // The achieved arc length is the requested one: the schedule is resolved on the
    // polyline table, not approximated from a sample index.
    assert.ok(Math.abs(placement.arcLength - placement.requestedArcLength) < 1e-9);
  }
});

test('the kernel primitives behave: double reflection, Newell normal, triangle overlap', () => {
  // One double reflection step transports a normal perpendicular to the next tangent.
  const first = doubleReflectionStep([0, 0, 1], [1, 0, 0], [1, 0.5, 0], [0, 0, 0], [0.894427, 0.447214, 0]);
  assert.ok(first !== null);
  assert.ok(Math.abs(first[0] * 0.894427 + first[1] * 0.447214) < 1e-6, 'the transported normal is perpendicular to the tangent');
  // A step along a straight line leaves the normal alone (no spurious rotation).
  const straightStep = doubleReflectionStep([0, 0, 1], [1, 0, 0], [1, 0, 0], [0, 0, 0], [1, 0, 0]);
  assert.ok(Math.abs(straightStep[2] - 1) < 1e-12);

  // The Newell normal of a rectangle in the XY plane is +Z.
  const normal = newellNormal([[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]]);
  assert.ok(Math.abs(normal[2] - 1) < 1e-12);

  // Triangle overlap: a shared region is an intersection, a separated pair is not.
  const a = [[0, 0, 0], [1, 0, 0], [0, 1, 0]];
  const b = [[0.2, 0.2, -1], [0.2, 0.2, 1], [0.8, 0.2, 0.5]];
  assert.equal(trianglesIntersect(a, b), true);
  const apart = [[10, 10, 10], [11, 10, 10], [10, 11, 10]];
  assert.equal(trianglesIntersect(a, apart), false);
});

test('the plan validator rejects an unknown field and an unsupported frame mode', () => {
  assert.throws(() => validateSweepPlan(rampPlan({ frameModeType: 'Frenet' })), /frameModeType/);
  assert.throws(() => validateSweepPlan({ ...rampPlan(), surprise: 1 }), /surprise/);
  assert.throws(() => validateSweepPlan(rampPlan({ chordTolerance: 0 })), /chordTolerance/);
  assert.deepEqual([...FRAME_MODE_TYPES], ['ParallelTransport', 'ZUpConstrained']);
  assert.ok(SWEEP_ERROR_CODES.curvatureExceedsProfileRadius.length > 0);
});
