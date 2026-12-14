import assert from 'node:assert/strict';
import test from 'node:test';

import { canonicalDigest } from '../../../src/core/canonical.mjs';
import {
  approvalSubjectOf,
  planPartialRebuild,
  verifyProtectedRegionsAndApprovals,
} from '../../../host/revisions/index.mjs';
import { NOW, cacheFor, digest, nodeOf, revisionOf } from './fixtures.mjs';

function approval(overrides = {}) {
  const decision = {
    decisionId: 'decision-1',
    verdictType: 'Approve',
    revisionId: 'rev-1',
    taskId: 'road',
    gateId: 'gate-road-surface',
    policy: digest('policy.main'),
    subjects: [],
    evidence: [],
    scope: { nodeIds: [], protectedRegionIds: [] },
    ...overrides,
  };
  decision.subject = approvalSubjectOf(decision);
  return decision;
}

test('negative 3: protected geometry change blocks with an exact unexpected-change report', () => {
  const building = nodeOf({ nodeId: 'building', version: 'v1' });
  const regionV1 = {
    regionId: 'protected-building-shell',
    subjectType: 'Component',
    nodeId: 'building',
    geometryDigest: digest('building.geometry.v1'),
    transformDigest: digest('building.transform.v1'),
  };
  const regionV2 = {
    ...regionV1,
    geometryDigest: digest('building.geometry.v2'),
  };
  const previous = revisionOf('rev-1', [building], { protectedRegions: [regionV1] });
  const candidate = revisionOf('rev-2', [building], { protectedRegions: [regionV2] });

  const verification = verifyProtectedRegionsAndApprovals(previous, candidate);

  assert.equal(verification.statusType, 'Rejected');
  const finding = verification.blockingFindings.find((entry) => entry.code === 'ProtectedGeometryChanged');
  assert.ok(finding);
  assert.equal(finding.regionId, 'protected-building-shell');
  assert.equal(finding.reasonType, 'DigestChanged');
  assert.deepEqual(finding.changedFields, ['geometryDigest']);
  const expectedDigest = canonicalDigest({
    subjectType: 'Component',
    nodeId: 'building',
    geometryDigest: regionV1.geometryDigest,
    transformDigest: regionV1.transformDigest,
  });
  const observedDigest = canonicalDigest({
    subjectType: 'Component',
    nodeId: 'building',
    geometryDigest: regionV2.geometryDigest,
    transformDigest: regionV2.transformDigest,
  });
  assert.equal(finding.expectedDigest, expectedDigest);
  assert.equal(finding.observedDigest, observedDigest);

  const report = verification.unexpectedChangesReport;
  assert.equal(report.reportType, 'UnexpectedProtectedChanges');
  assert.equal(report.entries.length, 1);
  assert.equal(report.entries[0].regionId, 'protected-building-shell');
  assert.equal(report.summary.checked, 1);
  assert.equal(report.summary.changed, 1);
});

test('negative 3b: removing a protected region is a protected change, not an omission', () => {
  const building = nodeOf({ nodeId: 'building', version: 'v1' });
  const region = {
    regionId: 'protected-building-shell',
    subjectType: 'Component',
    nodeId: 'building',
    geometryDigest: digest('building.geometry.v1'),
  };
  const previous = revisionOf('rev-1', [building], { protectedRegions: [region] });
  const candidate = revisionOf('rev-2', [building], { protectedRegions: [] });

  const verification = verifyProtectedRegionsAndApprovals(previous, candidate);

  assert.equal(verification.statusType, 'Rejected');
  const finding = verification.blockingFindings.find((entry) => entry.code === 'ProtectedGeometryChanged');
  assert.equal(finding.reasonType, 'RegionMissing');
  assert.equal(verification.unexpectedChangesReport.entries[0].changeType, 'RegionMissing');
});

test('negative 4: an old approval cannot be applied to an invalidated node of the new revision', () => {
  const roadV1 = nodeOf({ nodeId: 'road', version: 'v1' });
  const roadV2 = nodeOf({ nodeId: 'road', version: 'v2' });
  const previous = revisionOf('rev-1', [roadV1]);
  const candidate = revisionOf('rev-2', [roadV2]);
  const plan = planPartialRebuild(previous, candidate, { now: NOW });
  const decision = approval({
    revisionId: 'rev-1',
    subjects: [roadV1.contentDigest],
    scope: { nodeIds: ['road'], protectedRegionIds: [] },
  });

  const verification = verifyProtectedRegionsAndApprovals(previous, candidate, {
    plan,
    decisions: [decision],
  });

  assert.equal(verification.statusType, 'Rejected');
  const finding = verification.blockingFindings.find((entry) => entry.code === 'CrossRevisionApprovalMisuse');
  assert.ok(finding);
  assert.equal(finding.reasonType, 'ScopeInvalidated');
  assert.equal(verification.approvalChecks[0].accepted, false);
});

test('negative 4b: a decision whose subject was moved to another revision is refused', () => {
  const road = nodeOf({ nodeId: 'road', version: 'v1' });
  const previous = revisionOf('rev-1', [road]);
  const candidate = revisionOf('rev-1', [road]);
  const decision = approval({
    revisionId: 'rev-1',
    subjects: [road.contentDigest],
    scope: { nodeIds: ['road'], protectedRegionIds: [] },
  });
  decision.revisionId = 'rev-2';

  const verification = verifyProtectedRegionsAndApprovals(previous, candidate, { decisions: [decision] });

  assert.equal(verification.statusType, 'Rejected');
  assert.equal(verification.blockingFindings[0].code, 'CrossRevisionApprovalMisuse');
  assert.equal(verification.blockingFindings[0].reasonType, 'ApprovalSubjectMismatch');
});

test('positive 5: an old approval remains valid only for a scope proven unchanged by reuse bases', () => {
  const roadV1 = nodeOf({ nodeId: 'road', version: 'v1' });
  const roadV2 = nodeOf({ nodeId: 'road', version: 'v2' });
  const building = nodeOf({ nodeId: 'building', version: 'v1' });
  const region = {
    regionId: 'protected-building-shell',
    subjectType: 'Component',
    nodeId: 'building',
    geometryDigest: digest('building.geometry.v1'),
  };
  const previous = revisionOf('rev-1', [roadV1, building], { protectedRegions: [region] });
  const candidate = revisionOf('rev-2', [roadV2, building], { protectedRegions: [region] });
  const plan = planPartialRebuild(previous, candidate, {
    cacheEntries: [cacheFor(building)],
    now: NOW,
  });
  const decision = approval({
    revisionId: 'rev-1',
    taskId: 'building',
    gateId: 'gate-building',
    subjects: [building.contentDigest],
    scope: { nodeIds: ['building'], protectedRegionIds: ['protected-building-shell'] },
  });

  const verification = verifyProtectedRegionsAndApprovals(previous, candidate, {
    plan,
    decisions: [decision],
  });

  assert.equal(plan.reusableNodes[0].nodeId, 'building');
  assert.equal(verification.statusType, 'Verified');
  assert.equal(verification.approvalChecks[0].accepted, true);
  assert.equal(verification.approvalChecks[0].reasonType, 'ReuseBasisProven');
  assert.deepEqual(verification.blockingFindings, []);
});

test('negative 4c: an old approval with an empty scope cannot prove any unchanged area', () => {
  const roadV1 = nodeOf({ nodeId: 'road', version: 'v1' });
  const roadV2 = nodeOf({ nodeId: 'road', version: 'v2' });
  const previous = revisionOf('rev-1', [roadV1]);
  const candidate = revisionOf('rev-2', [roadV2]);
  const decision = approval({ subjects: [], scope: { nodeIds: [], protectedRegionIds: [] } });

  const verification = verifyProtectedRegionsAndApprovals(previous, candidate, { decisions: [decision] });

  assert.equal(verification.statusType, 'Rejected');
  assert.equal(verification.blockingFindings[0].reasonType, 'UnboundRevisionScope');
});
