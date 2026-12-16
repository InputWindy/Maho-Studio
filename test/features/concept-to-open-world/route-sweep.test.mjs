import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Utf8 } from '../../../sdk/index.mjs';
import { planWorld } from '../../../plugins/concept-to-open-world/planner.mjs';
import { prepareRouteSweep } from '../../../plugins/concept-to-open-world/route-sweep.mjs';
import { planCurveSweep } from '../../../plugins/blender/sweep/index.mjs';

const image = { width: 80, height: 120, sha256: sha256Utf8('independent input') };

function revision(edit = () => {}) {
  const input = {
    version: 1, title: 'Survey', imageSha256: image.sha256, usageType: 'LocalReview', basis: 'measured', upAxis: 'Y',
    regions: [
      { id: 'path', label: 'Path', protected: true, requiredAssetIds: [] },
      { id: 'isle', label: 'Off path', protected: false, requiredAssetIds: ['unknown'] },
    ],
    anchors: [[0, 1, 0], [4, 2, 3], [8, 3, 6], null].map((positionMeters, i) => ({
      id: String(i), label: String(i), regionId: positionMeters ? 'path' : 'isle', uv: null,
      positionMeters, evidenceType: positionMeters ? 'Inferred' : 'Unknown', note: '',
    })),
    links: [
      { id: 'first', from: '0', to: '1', widthMeters: 2, bidirectional: true },
      { id: 'last', from: '2', to: '1', widthMeters: 2, bidirectional: true },
    ],
    sightlines: [], assets: [], routes: [{ id: 'trip', label: 'Walk', anchorIds: ['0', '1', '2'] }],
  };
  edit(input);
  return planWorld(input, image);
}

function selection(plan) {
  return {
    routeId: 'trip', revisionDigest: plan.revisionDigest,
    profile: { origin: [1, 0], closed: true, points: [[0, 0], [2, 0], [2, -0.1], [0, -0.1]] },
  };
}

test('OW02 isolated handoff keeps the selected axis, route order and all unresolved input outside the route', () => {
  for (const upAxis of ['Y', 'Z']) {
    const plan = revision((i) => { i.upAxis = upAxis; });
    const original = structuredClone(plan);
    const options = selection(plan);
    const candidate = prepareRouteSweep(plan, options);
    assert.equal(candidate.imageSha256, image.sha256);
    assert.equal(candidate.revisionDigest, plan.revisionDigest);
    assert.equal(candidate.usageType, 'LocalReview');
    assert.equal(candidate.routeId, options.routeId);
    assert.deepEqual(plan, original);
    assert.equal(plan.statusType, 'NeedsInput');
    assert.ok(plan.intent.regions.find((r) => r.id === 'path').protected);
    options.profile.points[0][0] = 42;
    assert.equal(candidate.sweepPlan.profile.points[0][0], 0);
    assert.deepEqual(candidate.sweepPlan.path, {
      closed: false, pathType: 'Polyline',
      points: upAxis === 'Y' ? [[0, 0, 1], [4, -3, 2], [8, -6, 3]] : [[0, 1, 0], [4, 2, 3], [8, 3, 6]],
    });
    const planned = planCurveSweep(candidate.sweepPlan);
    assert.equal(planned.statusType, 'Planned', JSON.stringify(planned.diagnostics));
    assert.equal(planned.frameModeType, 'ZUpConstrained');
    assert.equal(planned.unitSystem, 'METRIC');
    assert.equal(planned.scaleLength, 1);
  }
});

test('OW02 the selected route must be complete, open and constant-width', () => {
  const cases = [
    ['MissingLink', (i) => { i.links[1].bidirectional = false; }],
    ['MissingWidth', (i) => { i.links[0].widthMeters = null; }],
    ['VariableWidth', (i) => { i.links[1].widthMeters = 1; }],
    ['MissingPosition', (i) => { i.anchors[1].positionMeters = null; }],
    ['ClosedRoute', (i) => { i.routes[0].anchorIds.push('1', '0'); }],
    ['CoincidentEndpoints', (i) => { i.anchors[1].positionMeters = i.anchors[0].positionMeters; }],
  ];
  for (const [code, edit] of cases) {
    const plan = revision(edit);
    assert.throws(() => prepareRouteSweep(plan, selection(plan)), { code });
  }
});

test('OW02 refuses stale plans, edited derived data and incomplete profiles', () => {
  const cases = [
    ['RevisionMismatch', (_, o) => { o.revisionDigest = sha256Utf8('older'); }],
    ['RevisionMismatch', (p) => { p.intent.regions[0].protected = true; }],
    ['PlanMismatch', (p) => { p.routes[0].segments[0].lengthMeters = 0.5; }],
    ['PlanMismatch', (p) => { p.issues.length = 0; }],
    ['PlanMismatch', (p) => { p.statusType = 'Candidate'; }],
    ['UnknownRoute', (_, o) => { o.routeId = 'missing'; }],
    ['ProfileWidthMismatch', (_, o) => { o.profile.points[0][0] = -1; }],
    ['InvalidSweepInput', (_, o) => { delete o.profile.origin; }],
    ['InvalidProfilePoint', (_, o) => { o.profile.points[1][0] = Infinity; }],
    ['InvalidProfile', (_, o) => { o.profile.closed = 'false'; }],
    ['InvalidSweepInput', (_, o) => { o.smooth = true; }],
  ];
  for (const [code, edit] of cases) {
    const plan = revision();
    const options = selection(plan);
    edit(plan, options);
    assert.throws(() => prepareRouteSweep(plan, options), { code });
  }
});

test('OW02 leaves C25 numerical refusal intact for a vertical path', () => {
  const plan = revision((i) => {
    i.anchors[1].positionMeters = [0, 3, 0];
    i.anchors[2].positionMeters = [0, 6, 0];
  });
  const { sweepPlan } = prepareRouteSweep(plan, selection(plan));
  const preflight = planCurveSweep(sweepPlan);
  assert.notEqual(preflight.statusType, 'Planned');
  assert.match(JSON.stringify(preflight.diagnostics), /vertical|tangent/i);
});
