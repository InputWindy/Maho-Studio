// Work order C25 - the three refusals.
//
// A sweep that cannot be built must be refused *before* Blender is started, with a
// named code and with the offending segment index and position. The three refusals
// below are the ones a curve sweep actually meets in production:
//
//   1. a zero length path or two coincident control points, which has no frame at all;
//   2. a turn tighter than the profile's own radius, and a curve that passes through
//      a distant part of itself;
//   3. an interface plane that is not met, and a closed loop whose two ends do not
//      join.
//
// Every case also asserts that the author's control points come back unchanged: the
// kernel is not allowed to move a control point to make a plan succeed.
//
// No machine path is written into this file.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SWEEP_ERROR_CODES,
  planCurveSweep,
  validateSweepPlan,
} from '../../../plugins/blender/sweep/index.mjs';

const RECTANGLE = Object.freeze({
  points: [[-0.5, -0.2], [0.5, -0.2], [0.5, 0.2], [-0.5, 0.2]],
  origin: [0, 0],
  closed: true,
});

const SMALL_RECTANGLE = Object.freeze({
  points: [[-0.05, -0.03], [0.05, -0.03], [0.05, 0.03], [-0.05, 0.03]],
  origin: [0, 0],
  closed: true,
});

function cloneProfile(profile) {
  return { ...profile, points: profile.points.map((point) => [...point]) };
}

function assertRejectedWith(planned, code) {
  assert.equal(planned.statusType, 'Rejected', `expected a refusal, saw ${planned.statusType}`);
  assert.equal(planned.code, code);
  assert.ok(planned.diagnostics.some((entry) => entry.code === code && entry.severityType === 'Error'));
  assert.ok(planned.lossReport.entries.some((entry) => entry.code === code));
  // Every refusal is structured: at least one offending segment, with an index and a
  // position a caller can point at.
  assert.ok(planned.invalidSegments.length > 0, 'a refusal must name the offending segment');
  for (const segment of planned.invalidSegments) {
    assert.equal(typeof segment.index, 'number');
    assert.ok(Number.isInteger(segment.index));
    assert.ok(Array.isArray(segment.position) && segment.position.length === 3);
    assert.ok(typeof segment.message === 'string' && segment.message.length > 0);
  }
}

/** The refusal must not have edited the input: compare against a deep copy. */
function assertControlPointsUntouched(planned, inputPoints) {
  assert.deepEqual(planned.controlPoints, inputPoints);
  for (const [index, point] of inputPoints.entries()) {
    assert.deepEqual(planned.controlPoints[index], point);
  }
}

// ---------------------------------------------------------------------------------------------
// Refusal 1: a degenerate path
// ---------------------------------------------------------------------------------------------

test('refusal 1: two coincident control points are refused, the control points are untouched', () => {
  const points = [[0, 0, 0], [2, 0, 1], [2, 0, 1], [4, 0, 2]];
  const duplicated = points.map((point) => [...point]);
  const planned = planCurveSweep({
    curveId: 'degenerate-ramp',
    path: { pathType: 'CatmullRom', points: duplicated, closed: false },
    profile: cloneProfile(RECTANGLE),
    frameModeType: 'ParallelTransport',
  });
  assertRejectedWith(planned, SWEEP_ERROR_CODES.zeroLengthOrDegeneratePath);
  assertControlPointsUntouched(planned, duplicated);
  // The offending pair is index 1 (points 1 and 2 coincide).
  assert.deepEqual(planned.invalidSegments.map((entry) => entry.index), [1]);
  assert.equal(planned.invalidSegments[0].detailType, 'CoincidentControlPoints');
  assert.deepEqual(planned.invalidSegments[0].position, [2, 0, 1]);
});

test('refusal 1: a zero length path and a single point are both refused', () => {
  const collapsed = [[1, 1, 1], [1, 1, 1], [1, 1, 1]];
  const zeroLength = planCurveSweep({
    curveId: 'collapsed',
    path: { pathType: 'CatmullRom', points: collapsed.map((point) => [...point]), closed: false },
    profile: cloneProfile(RECTANGLE),
    frameModeType: 'ParallelTransport',
  });
  assertRejectedWith(zeroLength, SWEEP_ERROR_CODES.zeroLengthOrDegeneratePath);
  assert.deepEqual(zeroLength.invalidSegments.map((entry) => entry.index), [0, 1]);

  const single = [[0, 0, 0]];
  const onePoint = planCurveSweep({
    curveId: 'one-point',
    path: { pathType: 'Polyline', points: single.map((point) => [...point]), closed: false },
    profile: cloneProfile(RECTANGLE),
    frameModeType: 'ParallelTransport',
  });
  assertRejectedWith(onePoint, SWEEP_ERROR_CODES.zeroLengthOrDegeneratePath);
  assertControlPointsUntouched(onePoint, single);
  // Nothing geometric was invented: there is no sample and no placement.
  assert.deepEqual(onePoint.samples, []);
  assert.deepEqual(onePoint.placements, []);
});

test('refusal 1: an unknown document shape is refused by the validator, not by a silent default', () => {
  assert.throws(
    () => validateSweepPlan({
      curveId: 'bad',
      path: { pathType: 'Polyline', points: [[0, 0, 0], [1, 0, 0]], closed: false, smoothness: 7 },
      profile: cloneProfile(RECTANGLE),
      frameModeType: 'ParallelTransport',
    }),
    /smoothness/,
  );
  assert.throws(
    () => validateSweepPlan({
      curveId: 'bad cubic',
      path: { pathType: 'Polyline', points: [[0, 0, 0], [1, 0, 0]], closed: false },
      profile: cloneProfile(RECTANGLE),
      frameModeType: 'ParallelTransport',
    }),
    /curveId/,
  );
  assert.throws(
    () => validateSweepPlan({
      curveId: 'bad-bezier',
      path: { pathType: 'CubicBezier', points: [[0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0], [4, 0, 0]], closed: false },
      profile: cloneProfile(RECTANGLE),
      frameModeType: 'ParallelTransport',
    }),
    /3n\+1/,
  );
});

// ---------------------------------------------------------------------------------------------
// Refusal 2: curvature and self-intersection
// ---------------------------------------------------------------------------------------------

test('refusal 2: a turn tighter than the profile radius is refused with the segment index', () => {
  // A ring of radius 0.25 swept with a profile whose radial extent is 0.55: every
  // sample turns tighter than the profile reaches, so the inner side folds through
  // the centre of curvature.
  const knots = [];
  for (let index = 0; index < 8; index += 1) {
    const angle = (index / 8) * Math.PI * 2;
    knots.push([Math.cos(angle) * 0.25, Math.sin(angle) * 0.25, 0]);
  }
  const input = knots.map((point) => [...point]);
  const planned = planCurveSweep({
    curveId: 'tight-ring',
    path: { pathType: 'CatmullRom', points: input, closed: true },
    profile: cloneProfile(RECTANGLE),
    frameModeType: 'ParallelTransport',
  });
  assertRejectedWith(planned, SWEEP_ERROR_CODES.curvatureExceedsProfileRadius);
  assertControlPointsUntouched(planned, input);

  const allowed = planned.invalidSegments[0].allowedRadius;
  assert.ok(allowed > 0.4, `the profile radial extent must be reported, saw ${allowed}`);
  for (const segment of planned.invalidSegments) {
    assert.ok(segment.radius !== null && segment.radius <= allowed, `segment ${segment.index} radius ${segment.radius}`);
    assert.ok(segment.curvature > 0);
  }
  // The refusal carries the arc length table so a caller can locate the bad span.
  assert.ok(planned.samples.length > 5);
  assert.ok(planned.samples.every((sample) => typeof sample.arcLength === 'number'));
});

test('refusal 2: a curve that passes through its own sweep is refused as a self intersection', () => {
  // A closed lemniscate: two branches cross in the middle, so the swept tubes of the
  // two branches overlap even though the curvature is gentle everywhere.
  const knots = [];
  for (let index = 0; index < 12; index += 1) {
    const t = (index / 12) * Math.PI * 2;
    knots.push([Math.cos(t), 0.5 * Math.sin(2 * t), 0]);
  }
  const input = knots.map((point) => [...point]);
  const planned = planCurveSweep({
    curveId: 'lemniscate',
    path: { pathType: 'CatmullRom', points: input, closed: true },
    profile: cloneProfile(SMALL_RECTANGLE),
    frameModeType: 'ParallelTransport',
    chordTolerance: 2e-3,
    angleToleranceRad: 0.12,
  });

  // The curvature criterion passes (the profile is small), so the refusal has to come
  // from the swept surface intersecting itself.
  assert.ok(
    planned.totals.minCurvatureRadius > planned.profile.maxRadialExtent,
    `curvature ${planned.totals.minCurvatureRadius} must not be the reason`,
  );
  assertRejectedWith(planned, SWEEP_ERROR_CODES.selfIntersectionDetected);
  assertControlPointsUntouched(planned, input);
  const hit = planned.invalidSegments[0];
  assert.equal(hit.detailType, 'TriangleOverlap');
  assert.equal(typeof hit.otherIndex, 'number');
  assert.ok(hit.otherIndex !== hit.index);
  assert.ok(hit.index > hit.otherIndex, 'the later band is the one reported');
});

// ---------------------------------------------------------------------------------------------
// Refusal 3: seams
// ---------------------------------------------------------------------------------------------

function straightPlan(overrides = {}) {
  return {
    curveId: 'bridge-deck',
    path: { pathType: 'Polyline', points: [[0, 0, 0], [10, 0, 0]], closed: false },
    profile: { points: [[-2, -0.5], [2, -0.5], [2, 0.5], [-2, 0.5]], origin: [0, 0], closed: true },
    frameModeType: 'ParallelTransport',
    chordTolerance: 1e-4,
    ...overrides,
  };
}

test('refusal 3: an interface plane that the ring misses reports the measured deviation', () => {
  // The opening is declared 0.5 units away from where the sweep actually starts.
  const shifted = planCurveSweep(straightPlan({
    startInterface: { point: [0.5, 0, 0], normal: [-1, 0, 0], width: 1, height: 4, positionTolerance: 1e-3 },
  }));
  assertRejectedWith(shifted, SWEEP_ERROR_CODES.interfaceSeamDiscontinuity);
  assertControlPointsUntouched(shifted, [[0, 0, 0], [10, 0, 0]]);
  assert.equal(shifted.seamReport.statusType, 'Discontinuous');
  assert.equal(shifted.seamReport.startInterface.statusType, 'Discontinuous');
  assert.ok(Math.abs(shifted.seamReport.startInterface.planeDistance - 0.5) < 1e-12);
  const closure = shifted.diagnostics.find((entry) => entry.code === SWEEP_ERROR_CODES.interfaceSeamDiscontinuity);
  assert.equal(closure.subjectType, 'Interface');
  assert.match(closure.message, /plane distance/);

  // A rotated normal is refused on the orientation, not on the position.
  const rotated = planCurveSweep(straightPlan({
    endInterface: { point: [10, 0, 0], normal: [0, 1, 0], width: 1, height: 4, normalAngleToleranceRad: 1e-3 },
  }));
  assertRejectedWith(rotated, SWEEP_ERROR_CODES.interfaceSeamDiscontinuity);
  assert.ok(Math.abs(rotated.seamReport.endInterface.tangentAngleRad - Math.PI / 2) < 1e-9);

  // And a wrongly sized opening is refused on the dimensions.
  const wrongSize = planCurveSweep(straightPlan({
    startInterface: { point: [0, 0, 0], normal: [-1, 0, 0], width: 3, height: 4, widthTolerance: 1e-3 },
  }));
  assertRejectedWith(wrongSize, SWEEP_ERROR_CODES.interfaceSeamDiscontinuity);
  assert.ok(Math.abs(wrongSize.seamReport.startInterface.widthError - 2) < 1e-9);
});

test('refusal 3: a closed loop whose two ends do not join is reported as a seam discontinuity', () => {
  // A four segment Bezier ring of radius 10: every point closes exactly, but the last
  // handle is pulled sideways, so the curve leaves the seam on a different tangent
  // than the one it arrives with. The position closes and the curvature stays gentle,
  // which leaves the seam as the only defect.
  const radius = 10;
  const handle = radius * 0.5523;
  const points = [
    [radius, 0, 0], [radius, handle, 0], [handle, radius, 0], [0, radius, 0],
    [-handle, radius, 0], [-radius, handle, 0], [-radius, 0, 0], [-radius, -handle, 0],
    [-handle, -radius, 0], [0, -radius, 0], [handle * 0.8, -radius, 0], [radius - handle * 0.2, -handle, 0],
    [radius, 0, 0],
  ];
  const input = points.map((point) => [...point]);
  const planned = planCurveSweep({
    curveId: 'broken-loop',
    path: { pathType: 'CubicBezier', points: input, closed: true },
    profile: cloneProfile(SMALL_RECTANGLE),
    frameModeType: 'ParallelTransport',
    chordTolerance: 1e-2,
    angleToleranceRad: 0.2,
  });

  assert.equal(planned.statusType, 'Rejected');
  assertControlPointsUntouched(planned, input);
  assert.equal(planned.seamReport.closed, true);
  assert.equal(planned.seamReport.statusType, 'Discontinuous');
  // The position closes (the last control point is the first one) and the tangent does
  // not: the report has to say exactly that.
  assert.ok(Math.abs(planned.seamReport.positionGap) < 1e-9, `position gap ${planned.seamReport.positionGap}`);
  assert.ok(planned.seamReport.tangentAngleJumpRad > 0.05, `tangent jump ${planned.seamReport.tangentAngleJumpRad}`);
  const closure = planned.diagnostics.find((entry) => entry.code === SWEEP_ERROR_CODES.interfaceSeamDiscontinuity);
  assert.ok(closure !== undefined, 'the seam defect must be reported');
  assert.equal(closure.subjectType, 'Closure');
  assert.match(closure.message, /tangent angle jump/);
  assert.ok(planned.code === SWEEP_ERROR_CODES.interfaceSeamDiscontinuity || planned.diagnostics.some((entry) => entry.code === SWEEP_ERROR_CODES.interfaceSeamDiscontinuity));
});

test('refusal 3: a watertight closed Bezier ring is accepted, so the seam test is not a blanket refusal', () => {
  const radius = 10;
  const handle = radius * 0.5523;
  const knots = [
    [radius, 0, 0], [radius, handle, 0], [handle, radius, 0], [0, radius, 0],
    [-handle, radius, 0], [-radius, handle, 0], [-radius, 0, 0], [-radius, -handle, 0],
    [-handle, -radius, 0], [0, -radius, 0], [handle, -radius, 0], [radius, -handle, 0],
    [radius, 0, 0],
  ];
  const planned = planCurveSweep({
    curveId: 'sealed-loop',
    path: { pathType: 'CubicBezier', points: knots.map((point) => [...point]), closed: true },
    profile: cloneProfile(SMALL_RECTANGLE),
    frameModeType: 'ParallelTransport',
    chordTolerance: 1e-2,
    angleToleranceRad: 0.2,
  });
  assert.equal(planned.statusType, 'Planned', JSON.stringify(planned.diagnostics));
  assert.equal(planned.seamReport.statusType, 'Continuous');
  assert.ok(planned.seamReport.tangentAngleJumpRad < planned.tolerance.seamAngleToleranceRad);
  assert.ok(Math.abs(planned.totals.pathLength - 2 * Math.PI * radius) < 0.2, `ring length ${planned.totals.pathLength}`);
});
