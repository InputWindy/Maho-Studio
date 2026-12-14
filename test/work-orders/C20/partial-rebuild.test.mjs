import assert from 'node:assert/strict';
import test from 'node:test';

import { computeNodeKeyDigest, planPartialRebuild } from '../../../host/revisions/index.mjs';
import {
  NOW,
  bounded,
  box,
  cacheFor,
  dataInput,
  digest,
  materialAsset,
  nodeOf,
  observedMaterial,
  revisionOf,
  spatialBoundary,
} from './fixtures.mjs';

test('positive 1: replacing a road rebuilds the road, its vegetation and its interface, and reuses the distant building', () => {
  const roadV1 = nodeOf({
    nodeId: 'road',
    version: 'v1',
    spatialObservation: bounded(box([0, 0, 0], [10, 1, 10])),
  });
  const roadV2 = nodeOf({
    nodeId: 'road',
    version: 'v2',
    spatialObservation: bounded(box([0, 0, 0], [10, 1, 10])),
  });
  const vegetationV1 = nodeOf({
    nodeId: 'vegetation',
    version: 'v1',
    dependencies: [
      spatialBoundary({
        id: 'road-edge',
        targetNodeId: 'road',
        boundaryDigest: digest('road-edge.v1'),
      }),
    ],
    spatialObservation: bounded(box([2, 0, 2], [3, 2, 3]), { supportNodeIds: ['road'] }),
  });
  const vegetationV2 = nodeOf({
    nodeId: 'vegetation',
    version: 'v2',
    dependencies: [
      spatialBoundary({
        id: 'road-edge',
        targetNodeId: 'road',
        boundaryDigest: digest('road-edge.v2'),
      }),
    ],
    spatialObservation: bounded(box([2, 0, 2], [3, 2, 3]), { supportNodeIds: ['road'] }),
  });
  const interfaceV1 = nodeOf({
    nodeId: 'interface',
    version: 'v1',
    dependencies: [
      spatialBoundary({
        id: 'road-port',
        targetNodeId: 'road',
        boundaryDigest: digest('road-port.v1'),
      }),
    ],
    spatialObservation: bounded(box([9, 0, 9], [10, 1, 10]), { interfaceNodeIds: ['road'] }),
  });
  const interfaceV2 = nodeOf({
    nodeId: 'interface',
    version: 'v2',
    dependencies: [
      spatialBoundary({
        id: 'road-port',
        targetNodeId: 'road',
        boundaryDigest: digest('road-port.v2'),
      }),
    ],
    spatialObservation: bounded(box([9, 0, 9], [10, 1, 10]), { interfaceNodeIds: ['road'] }),
  });
  const building = nodeOf({
    nodeId: 'building',
    version: 'v1',
    spatialObservation: bounded(box([100, 0, 100], [110, 10, 110])),
  });
  const previous = revisionOf('rev-1', [roadV1, vegetationV1, interfaceV1, building]);
  const next = revisionOf('rev-2', [roadV2, vegetationV2, interfaceV2, building]);

  const plan = planPartialRebuild(previous, next, {
    cacheEntries: [cacheFor(building)],
    now: NOW,
  });

  assert.equal(plan.statusType, 'Planned');
  assert.deepEqual(
    plan.invalidatedNodes.map((entry) => entry.nodeId),
    ['interface', 'road', 'vegetation'],
  );
  assert.deepEqual(plan.rebuildOrder.slice(0, 1), ['road']);
  assert.ok(plan.rebuildOrder.indexOf('vegetation') > plan.rebuildOrder.indexOf('road'));
  assert.ok(plan.rebuildOrder.indexOf('interface') > plan.rebuildOrder.indexOf('road'));

  const vegetation = plan.invalidatedNodes.find((entry) => entry.nodeId === 'vegetation');
  assert.ok(vegetation.invalidationReasons.some((reason) => reason.code === 'SpatialBoundaryChanged'));
  const interfaceEntry = plan.invalidatedNodes.find((entry) => entry.nodeId === 'interface');
  assert.ok(interfaceEntry.invalidationReasons.some((reason) => reason.code === 'SpatialBoundaryChanged'));

  assert.deepEqual(plan.reusableNodes.map((entry) => entry.nodeId), ['building']);
  const basis = plan.reusableNodes[0].reuseBasis;
  assert.equal(basis.computeKeyDigest, computeNodeKeyDigest(building));
  assert.equal(basis.repeatabilityType, 'Deterministic');
  assert.equal(basis.verificationType, 'ContentDigestVerified');
  assert.equal(basis.contentDigest, building.contentDigest);
  assert.equal(basis.staleCacheEntry, false);
  assert.equal(basis.cacheEntryId, 'cache.building');
  assert.deepEqual(plan.blockingFindings, []);
});

test('positive 2: the same asset path with new bytes triggers same-name-different-content and rebuilds its consumers', () => {
  const assetPath = 'textures/stone_basecolor.png';
  const wallV1 = nodeOf({
    nodeId: 'wall',
    version: 'v1',
    dependencies: [materialAsset({ assetPath, contentDigest: digest('stone.bytes.v1') })],
    observedMaterials: [observedMaterial(assetPath, digest('stone.bytes.v1'))],
  });
  const wallV2 = nodeOf({
    nodeId: 'wall',
    version: 'v2',
    dependencies: [materialAsset({ assetPath, contentDigest: digest('stone.bytes.v2') })],
    observedMaterials: [observedMaterial(assetPath, digest('stone.bytes.v2'))],
  });
  const trimV1 = nodeOf({
    nodeId: 'trim',
    version: 'v1',
    dependencies: [dataInput('wall', wallV1.contentDigest)],
  });
  const trimV2 = nodeOf({
    nodeId: 'trim',
    version: 'v2',
    dependencies: [dataInput('wall', wallV2.contentDigest)],
  });
  const farBuilding = nodeOf({ nodeId: 'far-building', version: 'v1' });
  const previous = revisionOf('rev-1', [wallV1, trimV1, farBuilding]);
  const next = revisionOf('rev-2', [wallV2, trimV2, farBuilding]);

  const plan = planPartialRebuild(previous, next, {
    cacheEntries: [cacheFor(farBuilding)],
    now: NOW,
  });

  assert.equal(plan.statusType, 'Planned');
  assert.deepEqual(
    plan.invalidatedNodes.map((entry) => entry.nodeId),
    ['trim', 'wall'],
  );
  const wall = plan.invalidatedNodes.find((entry) => entry.nodeId === 'wall');
  const codes = wall.invalidationReasons.map((reason) => reason.code);
  assert.ok(codes.includes('SameNameDifferentContent'));
  assert.ok(codes.includes('MaterialDependencyChanged'));
  assert.ok(
    wall.invalidationReasons.some((reason) => reason.dependencyId === `ExternalAsset:${assetPath}`),
  );
  const trim = plan.invalidatedNodes.find((entry) => entry.nodeId === 'trim');
  assert.ok(trim.invalidationReasons.some((reason) => reason.code === 'ContentDigestChanged'));
  assert.deepEqual(plan.reusableNodes.map((entry) => entry.nodeId), ['far-building']);
});

test('positive 3: an undeclared spatial coupling pauses reuse and produces a creative-lead confirmation', () => {
  const roadV1 = nodeOf({
    nodeId: 'road',
    version: 'v1',
    spatialObservation: bounded(box([0, 0, 0], [10, 1, 10])),
  });
  const roadV2 = nodeOf({
    nodeId: 'road',
    version: 'v2',
    spatialObservation: bounded(box([0, 0, 0], [10, 1, 10])),
  });
  const bridge = nodeOf({
    nodeId: 'bridge',
    version: 'v1',
    spatialObservation: bounded(box([4, 1, 4], [6, 2, 6]), { supportNodeIds: [] }),
  });
  const bridgeAfter = nodeOf({
    nodeId: 'bridge',
    version: 'v1',
    spatialObservation: bounded(box([4, 1, 4], [6, 2, 6]), { supportNodeIds: ['road'] }),
  });
  const farBuilding = nodeOf({ nodeId: 'far-building', version: 'v1' });
  const previous = revisionOf('rev-1', [roadV1, bridge, farBuilding]);
  const next = revisionOf('rev-2', [roadV2, bridgeAfter, farBuilding]);

  const plan = planPartialRebuild(previous, next, {
    cacheEntries: [cacheFor(farBuilding)],
    now: NOW,
  });

  assert.equal(plan.statusType, 'PausedForBoundaryConfirmation');
  assert.deepEqual(plan.invalidatedNodes.map((entry) => entry.nodeId), ['road']);
  assert.deepEqual(plan.pausedNodes, [{ nodeId: 'bridge', statusType: 'PausedForBoundaryConfirmation' }]);
  assert.deepEqual(plan.reusableNodes.map((entry) => entry.nodeId), ['far-building']);

  const confirmation = plan.boundaryConfirmations[0];
  assert.equal(confirmation.nodeId, 'bridge');
  assert.equal(confirmation.changedNodeId, 'road');
  assert.equal(confirmation.reasonType, 'SupportRelationChanged');
  assert.equal(confirmation.requiresRoleType, 'CreativeLead');
  assert.equal(confirmation.statusType, 'PausedForBoundaryConfirmation');
  assert.match(confirmation.confirmationId, /^sha256:[0-9a-f]{64}$/);
  assert.ok(plan.expandedReviewReasons.some((reason) => reason.code === 'UndeclaredSpatialDependency'));
  assert.deepEqual(plan.blockingFindings, []);
});

test('positive 3b: a newly overlapping observed bound box pauses reuse without a declared edge', () => {
  const roadV1 = nodeOf({
    nodeId: 'road',
    version: 'v1',
    spatialObservation: bounded(box([0, 0, 0], [10, 1, 10])),
  });
  const roadV2 = nodeOf({
    nodeId: 'road',
    version: 'v2',
    spatialObservation: bounded(box([0, 0, 0], [10, 1, 10])),
  });
  const propV1 = nodeOf({
    nodeId: 'prop',
    version: 'v1',
    spatialObservation: bounded(box([20, 0, 20], [21, 1, 21])),
  });
  const propV2 = nodeOf({
    nodeId: 'prop',
    version: 'v1',
    spatialObservation: bounded(box([5, 0, 5], [6, 1, 6])),
  });
  const previous = revisionOf('rev-1', [roadV1, propV1]);
  const next = revisionOf('rev-2', [roadV2, propV2]);

  const plan = planPartialRebuild(previous, next, { now: NOW });

  assert.equal(plan.statusType, 'PausedForBoundaryConfirmation');
  assert.equal(plan.boundaryConfirmations[0].reasonType, 'BoundingBoxRelationChanged');
  assert.deepEqual(plan.pausedNodes.map((entry) => entry.nodeId), ['prop']);
});

test('positive 3c: a tool binding change invalidates even when the node content is unchanged', () => {
  const renderV1 = nodeOf({
    nodeId: 'render',
    version: 'v1',
    toolBinding: {
      toolId: 'blender',
      executableDigest: digest('blender.executable.v1'),
      environmentDigest: digest('blender.environment.v1'),
    },
  });
  const renderV2 = nodeOf({
    nodeId: 'render',
    version: 'v1',
    toolBinding: {
      toolId: 'blender',
      executableDigest: digest('blender.executable.v1'),
      environmentDigest: digest('blender.environment.v2'),
    },
  });
  const previous = revisionOf('rev-1', [renderV1]);
  const next = revisionOf('rev-2', [renderV2]);

  const plan = planPartialRebuild(previous, next, { now: NOW });

  assert.equal(plan.statusType, 'Planned');
  assert.deepEqual(plan.invalidatedNodes.map((entry) => entry.nodeId), ['render']);
  assert.ok(
    plan.invalidatedNodes[0].invalidationReasons.some((reason) => reason.code === 'ToolBindingChanged'),
  );
  assert.deepEqual(plan.reusableNodes, []);
});

test('negative 5: a dependency cycle is rejected instead of ordered arbitrarily', () => {
  const a = nodeOf({
    nodeId: 'a',
    version: 'v1',
    dependencies: [dataInput('b', digest('b.content'))],
  });
  const b = nodeOf({
    nodeId: 'b',
    version: 'v1',
    dependencies: [dataInput('a', digest('a.content'))],
  });
  const revision = revisionOf('rev-1', [a, b]);

  const plan = planPartialRebuild(revision, revision, { now: NOW });

  assert.equal(plan.statusType, 'Blocked');
  assert.equal(plan.blockingFindings[0].code, 'DependencyCycle');
  assert.deepEqual(plan.rebuildOrder, []);
});

test('positive 4: an unknown dependency expands review and invalidates conservatively', () => {  const unknown = nodeOf({
    nodeId: 'unknown-holder',
    version: 'v1',
    dependencies: [
      {
        dependencyId: 'unknown-1',
        dependencyType: 'UnknownDependency',
        targetNodeId: 'road',
        name: 'undocumented-source',
      },
    ],
  });
  const roadV1 = nodeOf({ nodeId: 'road', version: 'v1' });
  const roadV2 = nodeOf({ nodeId: 'road', version: 'v2' });
  const previous = revisionOf('rev-1', [roadV1, unknown]);
  const next = revisionOf('rev-2', [roadV2, unknown]);

  const plan = planPartialRebuild(previous, next, { now: NOW });

  assert.equal(plan.statusType, 'Planned');
  assert.ok(plan.invalidatedNodes.some((entry) => entry.nodeId === 'unknown-holder'));
  assert.ok(
    plan.expandedReviewReasons.some(
      (reason) =>
        reason.code === 'UnknownDependencyConservativeExpansion' &&
        reason.reasonType === 'UnknownDependency',
    ),
  );
  assert.deepEqual(plan.reusableNodes, []);
});
